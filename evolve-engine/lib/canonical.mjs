import { createHash } from "node:crypto";

export class EngineError extends Error {
  constructor(code, message = code, exit = 2, details = null) {
    super(message);
    Object.assign(this, { code, exit, details });
  }
}

export function requireThat(condition, code, message, exit, details) {
  if (!condition) throw new EngineError(code, message, exit, details);
}

export const compare = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
export const sorted = values => [...values].sort(compare);
export const isHash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export const isId = value => typeof value === "string" && /^[A-Za-z0-9_-][A-Za-z0-9_.:-]*$/.test(value);
export const isNatural = value => Number.isSafeInteger(value) && value >= 0;
export const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
export const record = entries => Object.assign(Object.create(null), Object.fromEntries(entries ?? []));
export const owns = (object, key) => Object.hasOwn(object, key);

export function shape(value, fields, code = "INVALID_SCHEMA") {
  const required = fields.split(" ");
  requireThat(isRecord(value) && Object.keys(value).length === required.length &&
    required.every(key => owns(value, key)), code, `Expected fields: ${fields}`);
  return value;
}

function string(value) {
  requireThat(!/[\uD800-\uDFFF]/u.test(value), "INVALID_UNICODE");
  return JSON.stringify(value);
}

export function canonical(value) {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") return string(value);
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  if (Array.isArray(value)) return `[${Array.from(value, canonical).join(",")}]`;
  if (isRecord(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    return `{${sorted(Object.keys(value)).map(key => `${string(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  throw new EngineError("INVALID_CANONICAL_VALUE");
}

export const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
export const hash = (tag, value) => sha256(canonical([tag, value]));
export function utf8(bytes) {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new EngineError("INVALID_UTF8");
  }
}

/** Strict JSON with lexical number spelling and source spans available to callers. */
export function parseJSON(input, { decimals = false, spans = false } = {}) {
  const source = typeof input === "string" ? input : utf8(input);
  let pos = 0;
  function whitespace() {
    while (pos < source.length && /[ \t\r\n]/.test(source[pos])) pos++;
  }
  function fail() {
    throw new EngineError("INVALID_JSON", `Invalid JSON at offset ${pos}`);
  }
  function readString() {
    const token = /^"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/.exec(source.slice(pos));
    if (!token) fail();
    pos += token[0].length;
    const value = JSON.parse(token[0]);
    string(value);
    return value;
  }
  function node(depth) {
    requireThat(depth <= 256, "INVALID_JSON", "JSON nesting exceeds 256");
    whitespace();
    const start = pos;
    let value;
    let type;
    const children = [];
    if (source[pos] === "{" || source[pos] === "[") {
      const object = source[pos++] === "{";
      const close = object ? "}" : "]";
      type = object ? "object" : "array";
      value = object ? record() : [];
      whitespace();
      while (source[pos] !== close) {
        whitespace();
        const entryStart = pos;
        const key = object ? readString() : String(children.length);
        if (object) {
          requireThat(!owns(value, key), "DUPLICATE_KEY", key);
          whitespace();
          if (source[pos++] !== ":") fail();
        }
        const child = node(depth + 1);
        value[key] = child.value;
        whitespace();
        children.push({ key, entryStart, entryEnd: child.end, ...child });
        if (source[pos] === close) break;
        if (source[pos++] !== ",") fail();
        whitespace();
        if (source[pos] === close) fail();
      }
      pos++;
    } else if (source[pos] === '"') {
      type = "string";
      value = readString();
    } else {
      const token = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(source.slice(pos))?.[0];
      if (!token) fail();
      pos += token.length;
      type = token === "null" ? "null" : /^[tf]/.test(token) ? "boolean" : "number";
      if (type === "number" && !decimals) requireThat(/^-?(?:0|[1-9]\d*)$/.test(token),"UNSAFE_NUMBER");
      value = type !== "number" ? JSON.parse(token) : decimals ? new Decimal(token) : Number(token);
      if (!decimals && type === "number") requireThat(Number.isSafeInteger(value), "UNSAFE_NUMBER");
    }
    return { type, value, start, end: pos, children };
  }
  const tree = node(0);
  whitespace();
  if (pos !== source.length) fail();
  return spans ? tree : tree.value;
}

export class Decimal {
  constructor(text) {
    this.text = text;
  }
}

export const SCALE = 10n ** 18n;
export const MILLION = 1_000_000;
export function divide(numerator, denominator) {
  requireThat(denominator !== 0n, "ZERO_DENOMINATOR");
  const negative = (numerator < 0n) !== (denominator < 0n);
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  const rounded = (2n * n + d) / (2n * d);
  return negative ? -rounded : rounded;
}

export function fraction(input) {
  const spelling = input instanceof Decimal ? input.text : String(input);
  const match = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(spelling);
  requireThat(match && spelling.length <= 1024, "INVALID_DECIMAL", spelling.slice(0, 80));
  const [, sign, whole, fractionDigits = "", exponent = "0"] = match;
  const power = Number(exponent) - fractionDigits.length;
  requireThat(Math.abs(power) <= 4096, "INVALID_DECIMAL", spelling);
  const signed = BigInt(whole + fractionDigits) * (sign === "-" ? -1n : 1n);
  return power < 0 ? [signed, 10n ** BigInt(-power)] : [signed * 10n ** BigInt(power), 1n];
}

export function fixed(value) {
  const [n, d] = fraction(value);
  return divide(n * SCALE, d);
}
export const fromQ = value => BigInt(value) * 10n ** 12n;
export const toQ = value => Number(divide(value, 10n ** 12n));
export const mul = (a, b) => divide(a * b, SCALE);
export const div = (a, b) => divide(a * SCALE, b);
export const clamp = (value, low, high) => value < low ? low : value > high ? high : value;

export function sqrt(value) {
  requireThat(value >= 0n, "SQRT_DOMAIN");
  const radicand = value * SCALE;
  if (radicand === 0n) return 0n;
  let root = 1n << BigInt(Math.ceil(radicand.toString(2).length / 2));
  for (;;) {
    const next = (root + radicand / root) / 2n;
    if (next >= root) return radicand - root * root > root ? root + 1n : root;
    root = next;
  }
}

export function exp(value) {
  let halvings = 0;
  while (value < -SCALE / 8n || value > SCALE / 8n) {
    value = divide(value, 2n);
    halvings++;
  }
  let term = SCALE;
  let sum = SCALE;
  for (let i = 1n; i <= 32n; i++) {
    term = divide(mul(term, value), i);
    sum += term;
  }
  for (let i = 0; i < halvings; i++) sum = mul(sum, sum);
  return sum;
}

function logSeries(z) {
  const squared = mul(z, z);
  let term = z;
  let sum = 0n;
  for (let i = 0n; i < 32n; i++) {
    sum += divide(term, 2n * i + 1n);
    term = mul(term, squared);
  }
  return 2n * sum;
}
const logTwo = logSeries(divide(SCALE, 3n));
export function ln(value) {
  requireThat(value > 0n, "LOG_DOMAIN");
  let power = 0n;
  while (value < SCALE) {
    value *= 2n;
    power--;
  }
  while (value >= 2n * SCALE) {
    value = divide(value, 2n);
    power++;
  }
  return power * logTwo + logSeries(div(value - SCALE, value + SCALE));
}

export function normalize(raw, low, high, direction = "max") {
  const [a, ad] = fraction(raw);
  const [l, ld] = fraction(low);
  const [h, hd] = fraction(high);
  const width = h * ld - l * hd;
  const offset = (a * ld - l * ad) * hd;
  const total = width * ad;
  requireThat(width > 0n && offset >= 0n && offset <= total, "OUT_OF_BOUNDS");
  return Number(divide((direction === "min" ? total - offset : offset) * BigInt(MILLION), total));
}

export function weightedDraw(weights, seed, ticket, purpose, version = 3) {
  const entries = Object.entries(weights).filter(([, p]) => p > 0n)
    .sort(([a], [b]) => compare(a, b))
    .map(([id, p]) => [id, version >= 3 ? p : divide(p, 10n ** 6n) || 1n]);
  const total = entries.reduce((sum, [, weight]) => sum + weight, 0n);
  const size = 1n << 256n;
  requireThat(total > 0n && total <= size, "INVALID_WEIGHTS");
  const limit = size - size % total;
  for (let counter = 0; ; counter++) {
    const draw = BigInt(`0x${hash("draw", [seed, ticket, purpose, counter])}`);
    if (draw >= limit) continue;
    let remaining = draw % total;
    for (const [id, weight] of entries) {
      if (remaining < weight) return id;
      remaining -= weight;
    }
  }
}

export const experimentKey = c => hash("experiment",[c.seed,c.baseline,c.mode,c.profile,c.evaluation,c.release,c.scope,c.initialArms]);
export const executionKey = (c,requestId) => hash("execution",[c.experimentKey,c.runId,requestId]);
