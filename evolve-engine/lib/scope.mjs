import { canonical, compare, parseJSON, requireThat, utf8 } from "./canonical.mjs";
import { changedBytes, editScript, unified } from "./diff.mjs";
import { entriesByPath, relativePath, snapshotDelta } from "./snapshot.mjs";

const empty = Buffer.alloc(0);
const supported = condition => requireThat(condition, "UNSUPPORTED_CONFIG_SYNTAX");
const boundary = (condition, message) => requireThat(condition, "OUT_OF_SCOPE", message);
const literalKey = (segments) => canonical(segments);
const equalPath = (a, b) => literalKey(a) === literalKey(b);
const prefixOf = (a, b) => a.length <= b.length && a.every((key, i) => key === b[i]);

function linesWithOffsets(source) {
  const result = [];
  const pattern = /[^\n]*\n|[^\n]+$/g;
  for (const match of source.matchAll(pattern)) result.push({ text: match[0], start: match.index });
  return result;
}

export function blocks(source) {
  let open = null;
  const result = [];
  for (const { text, start } of linesWithOffsets(source)) {
    const marker = text.trim();
    if (marker === "# EVOLVE-BLOCK-START") {
      requireThat(open === null, "INVALID_BLOCK_MARKERS");
      open = start + text.length;
    } else if (marker === "# EVOLVE-BLOCK-END") {
      requireThat(open !== null, "INVALID_BLOCK_MARKERS");
      result.push({ start: open, end: start, text: source.slice(open, start) });
      open = null;
    }
  }
  requireThat(open === null, "INVALID_BLOCK_MARKERS");
  return result;
}

const bareToml = "[A-Za-z0-9_-]+";
const doubleQuoted = '"(?:[^"\\\\\x00-\x1f]|\\\\.)*"';
const singleQuoted = "'[^'\x00-\x1f]*'";
const quoted = `(?:${doubleQuoted}|${singleQuoted})`;
const tomlKey = `(?:${quoted}|${bareToml})`;
const tomlPath = `${tomlKey}(?:[ \\t]*\\.[ \\t]*${tomlKey})*`;
const yamlKey = `(?:${quoted}|[A-Za-z0-9_][A-Za-z0-9_. -]*?)`;

function unquote(token) {
  if (token.startsWith("'")) return token.slice(1, -1);
  return token.startsWith('"') ? parseJSON(token) : token;
}

function splitComment(text) {
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quote === '"' && char === "\\") i++;
    else if (quote === char) quote = null;
    else if (!quote && (char === "'" || char === '"') &&
      (i === 0 || /\s/.test(text[i - 1]))) quote = char;
    else if (!quote && char === "#" && (i === 0 || /\s/.test(text[i - 1]))) return i;
  }
  return text.length;
}

function validateScalar(token, media) {
  if (new RegExp(`^${quoted}$`).test(token)) {
    unquote(token);
    return;
  }
  if (/^(?:true|false|[+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(token)) return;
  if (media === "toml") supported(/^(?:[+-]?(?:inf|nan)|0x[0-9a-fA-F](?:_?[0-9a-fA-F])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*|\d{4}-\d\d-\d\d(?:[Tt ][\d:.+-]+[Zz]?)?)$/.test(token));
  else supported(token === "null" || token === "~" ||
    (/^[A-Za-z0-9_][^\x00-\x1f\[\]{}&*!|>]*$/.test(token) && !/:\s/.test(token)));
}

/** Bounded mapping parser. Entries retain independent value and syntactic spans. */
function mapping(source, media) {
  const nodes = new Map();
  const explicitTables = new Set();
  let table = [];
  const yamlStack = [{ indent: -1, path: [], childIndent: null }];
  let previousMap = null;
  function add(keys, node) {
    const id = literalKey(keys);
    requireThat(!nodes.has(id), "DUPLICATE_KEY", id);
    for (let i = 1; i < keys.length; i++) {
      const parent = nodes.get(literalKey(keys.slice(0, i)));
      supported(!parent || parent.type === "object");
    }
    if (node.type !== "object") {
      supported(![...nodes.values()].some(other => prefixOf(keys, other.path)));
    }
    nodes.set(id, { ...node, path: keys });
  }
  for (const { text, start } of linesWithOffsets(source)) {
    const body = text.replace(/\r?\n$/, "");
    if (/^\s*(?:#.*)?$/.test(body)) continue;
    if (media === "toml") {
      const header = new RegExp(`^[ \\t]*\\[\\s*(${tomlPath})\\s*\\][ \\t]*(?:#.*)?$`).exec(body);
      if (header) {
        table = Array.from(header[1].matchAll(new RegExp(tomlKey, "g")), match => unquote(match[0]));
        const id = literalKey(table);
        requireThat(!explicitTables.has(id), "DUPLICATE_KEY", id);
        explicitTables.add(id);
        add(table, { type: "object", start, end: start + text.length });
        continue;
      }
    }
    const pattern = media === "toml" ? `^([ \\t]*)(${tomlPath})[ \\t]*=[ \\t]*(.*)$` :
      `^( *)(${yamlKey})[ ]*:(?: +|$)(.*)$`;
    const match = new RegExp(pattern).exec(body);
    supported(match);
    const [, leading, name, suffix] = match;
    const value = suffix.slice(0, splitComment(suffix)).trimEnd();
    const valueStart = start + body.length - suffix.length;
    let parent = table;
    if (media === "yaml") {
      const indent = leading.length;
      if (previousMap) supported(indent > previousMap.indent);
      if (previousMap) yamlStack.push(previousMap);
      while (yamlStack.at(-1).indent >= indent) yamlStack.pop();
      const level = yamlStack.at(-1);
      level.childIndent ??= indent;
      supported(level.childIndent === indent);
      parent = level.path;
      previousMap = value ? null : { indent, path: [...parent, unquote(name)], childIndent: null };
    }
    const keys = media === "toml"
      ? [...parent, ...Array.from(name.matchAll(new RegExp(tomlKey, "g")), token => unquote(token[0]))]
      : [...parent, unquote(name)];
    if (value) validateScalar(value, media);
    else supported(media === "yaml");
    add(keys, {
      type: value ? "scalar" : "object", text: value, start: valueStart, end: valueStart + value.length,
      entryStart: start, entryEnd: suffix.slice(value.length).trim() ? valueStart + value.length : start + text.length,
    });
  }
  supported(previousMap === null);
  return nodes;
}

function jsonNodes(source) {
  const nodes = new Map();
  const root = parseJSON(source, { decimals: true, spans: true });
  function visit(node, path, parent) {
    nodes.set(literalKey(path), { ...node, path, parent, text: source.slice(node.start, node.end) });
    for (const child of node.children) visit(child, [...path, child.key], node);
  }
  visit(root, [], null);
  return nodes;
}

export const parseConfig = (source, media) => media === "json" ? jsonNodes(source) : mapping(source, media);

function masked(source, spans) {
  let offset = 0;
  const segments = [];
  for (const { start, end, id } of [...spans].sort((a, b) => a.start - b.start)) {
    boundary(start >= offset, "Overlapping source spans");
    segments.push(source.slice(offset, start));
    if (id !== null) segments.push(id);
    offset = end;
  }
  segments.push(source.slice(offset));
  // Keep sentinel values typed by using separate chunks before comparison.
  return segments.reduce((out, part) => {
    if (typeof part === "string" && typeof out.at(-1) === "string") out[out.length - 1] += part;
    else out.push(part);
    return out;
  }, []);
}

function configChanges(before, after, units) {
  const media = units[0].media;
  const left = parseConfig(before, media);
  const right = parseConfig(after, media);
  const oldSpans = [];
  const newSpans = [];
  const removed = new Map();
  const inserted = new Map();
  const changed = [];
  for (const unit of units) {
    const key = literalKey(unit.key);
    const a = left.get(key);
    const b = right.get(key);
    if (!a && !b) continue;
    if (a?.text === b?.text) continue;
    const op = !a ? "create" : !b ? "delete" : "replace";
    boundary(unit.operations.includes(op), unit.id);
    boundary(media === "json" || (a ?? b).type === "scalar", unit.id);
    if (a && b) {
      oldSpans.push({ start: a.start, end: a.end, id: [unit.id] });
      newSpans.push({ start: b.start, end: b.end, id: [unit.id] });
    } else {
      const node = a ?? b;
      boundary(media !== "json" || node.parent?.type === "object", "Array insertion or deletion changes sibling indices");
      const target = a ? oldSpans : newSpans;
      target.push({ start: node.entryStart, end: node.entryEnd, id: null });
      if (media === "json") {
        const groups = a ? removed : inserted;
        if (!groups.has(node.parent)) groups.set(node.parent, new Set());
        groups.get(node.parent).add(node.entryStart);
      } else boundary((a ? before : after).slice(node.entryEnd).startsWith("\n") === false ||
        !/[^\s]/.test((a ? before : after).slice(node.end, node.entryEnd)), "Ambiguous entry ownership");
    }
    changed.push(unit.id);
  }
  function separators(source, groups, spans) {
    for (const [parent, keys] of groups) {
      const kept = parent.children.map((child, i) => keys.has(child.entryStart) ? -1 : i).filter(i => i >= 0);
      const keepAfter = new Set(kept.slice(0, -1));
      for (let i = 0; i + 1 < parent.children.length; i++) {
        if (keepAfter.has(i)) continue;
        const a = parent.children[i].end;
        const b = parent.children[i + 1].entryStart;
        const comma = source.slice(a, b).indexOf(",") + a;
        spans.push({ start: comma, end: comma + 1, id: null });
      }
    }
  }
  separators(before, removed, oldSpans);
  separators(after, inserted, newSpans);
  boundary(canonical(masked(before, oldSpans)) === canonical(masked(after, newSpans)), "Immutable config source changed");
  return changed;
}

function groupUnits(scope) {
  const result = new Map();
  for (const unit of scope) {
    relativePath(unit.path);
    const group = result.get(unit.path) ?? [];
    group.push(unit);
    result.set(unit.path, group);
  }
  return result;
}

export function validateScope(scope) {
  for (const units of groupUnits(scope).values()) {
    const first = units[0];
    for (const unit of units) {
      requireThat(unit.kind === first.kind && unit.media === first.media, "OVERLAPPING_UNITS");
      if (unit.kind === "file") requireThat(units.length === 1 && unit.block === null && unit.key === null, "OVERLAPPING_UNITS");
      if (unit.kind === "block") requireThat(unit.key === null && Number.isSafeInteger(unit.block) &&
        unit.block >= 0 && unit.operations.length === 1 && unit.operations[0] === "replace" &&
        units.filter(other => other.block === unit.block).length === 1, "INVALID_BLOCK_SCOPE");
      if (unit.kind === "key") requireThat(unit.block === null && Array.isArray(unit.key) &&
        unit.key.length > 0 && unit.key.every(key => typeof key === "string") &&
        ["json", "yaml", "toml"].includes(unit.media) &&
        !units.some(other => other !== unit && prefixOf(other.key, unit.key)), "OVERLAPPING_UNITS");
    }
  }
}

export const optionalFiles = scope => scope.filter(unit => unit.kind === "file" &&
  unit.operations.some(op => op === "create" || op === "delete")).map(unit => unit.path);

export function unitContents(scope, entries, blob, { baseline = false } = {}) {
  const files = entriesByPath(entries);
  const values = new Map();
  for (const [file, units] of groupUnits(scope)) {
    const row = files.get(file);
    if (!row) requireThat(optionalFiles(units).length === 1 && (!baseline || units[0].operations.includes("create")),
      "MISSING_MUTABLE_FILE", file);
    const bytes = row ? blob(row[3]) : empty;
    const source = utf8(bytes);
    const blockNodes = units[0].kind === "block" ? blocks(source) : null;
    const keyNodes = units[0].kind === "key" ? parseConfig(source, units[0].media) : null;
    if (row && units[0].kind === "file" && ["json", "yaml", "toml"].includes(units[0].media)) parseConfig(source, units[0].media);
    for (const unit of units) {
      if (unit.kind === "block") requireThat(blockNodes[unit.block], "UNKNOWN_BLOCK", unit.id);
      const keyNode = keyNodes?.get(literalKey(unit.key));
      if (keyNodes && baseline) requireThat(keyNode || unit.operations.includes("create"), "UNKNOWN_KEY", unit.id);
      if (keyNode && unit.media !== "json") supported(keyNode.type === "scalar");
      values.set(unit.id, unit.kind === "file" ? bytes : Buffer.from(
        blockNodes?.[unit.block]?.text ?? keyNode?.text ?? ""));
    }
  }
  return values;
}

export function inspectChanges(scope, before, after, blob, { version = 3, newModes = {}, permitted = null, patch = true } = {}) {
  const files = [];
  const patchFiles = [];
  const changed = new Set();
  let bytes = 0;
  const groups = groupUnits(scope);
  for (const delta of snapshotDelta(before, after)) {
    const { file, before: a, after: b } = delta;
    const units = groups.get(file);
    boundary(units, file);
    const op = !a ? "create" : !b ? "delete" : "replace";
    boundary(!b || b[1] === (a ? a[1] : (newModes[file] ?? 0o644)), file);
    const old = a ? blob(a[3]) : null;
    const next = b ? blob(b[3]) : null;
    const left = old ? utf8(old) : "";
    const right = next ? utf8(next) : "";
    let ids;
    if (units[0].kind === "file") {
      boundary(units[0].operations.includes(op), file);
      if (b && ["json", "yaml", "toml"].includes(units[0].media)) parseConfig(right, units[0].media);
      ids = [units[0].id];
    } else {
      boundary(a && b, file);
      if (units[0].kind === "block") {
        const x = blocks(left);
        const y = blocks(right);
        boundary(x.length === y.length, file);
        ids = [];
        const ls = [];
        const rs = [];
        x.forEach((node, i) => {
          if (node.text === y[i].text) return;
          const unit = units.find(item => item.block === i);
          boundary(unit, file);
          ids.push(unit.id);
          ls.push({ ...node, id: [unit.id] });
          rs.push({ ...y[i], id: [unit.id] });
        });
        boundary(canonical(masked(left, ls)) === canonical(masked(right, rs)), file);
      } else ids = configChanges(left, right, units);
    }
    boundary(ids.length && (!permitted || ids.every(id => permitted.includes(id))), file);
    const script = editScript(old ?? empty, next ?? empty, version);
    bytes += changedBytes(script);
    ids.sort(compare).forEach(id => changed.add(id));
    files.push({ path: file, op, before: a?.[3] ?? null, after: b?.[3] ?? null,
      modeBefore: a?.[1] ?? null, modeAfter: b?.[1] ?? null, units: ids });
    patchFiles.push({ path: file, before: old, after: next, script });
  }
  return { units: [...changed].sort(compare), files, changedBytes: bytes, patch: patch ? unified(patchFiles) : null };
}

/** Combine disjoint unit changes by transplanting source spans into the ancestor. */
export function mergeFile(units, base, left, right, leftIds, rightIds) {
  const relevant = units.filter(unit => leftIds.includes(unit.id) || rightIds.includes(unit.id));
  if (relevant.every(unit => leftIds.includes(unit.id))) return left;
  if (relevant.every(unit => rightIds.includes(unit.id))) return right;
  const source = utf8(base);
  const versions = [utf8(left), utf8(right)];
  const kind = units[0].kind;
  const media = units[0].media;
  const parsed = [source, ...versions].map(text => kind === "block" ? blocks(text) : parseConfig(text, media));
  const operations = relevant.map(unit => {
    const which = leftIds.includes(unit.id) ? 1 : 2;
    const get = nodes => kind === "block" ? nodes[unit.block] : nodes.get(literalKey(unit.key));
    const old = get(parsed[0]);
    const next = get(parsed[which]);
    if (old && next) return { start: old.start, end: old.end, value: next.text };
    // Entry edits use the exact lexical delta, including its required separator.
    const version = versions[which - 1];
    const spans = relevant.filter(other => other !== unit &&
      (which === 1 ? leftIds : rightIds).includes(other.id)).map(other => {
      const node = item => parsed[item].get(literalKey(other.key));
      return [node(0), node(which)];
    });
    requireThat(spans.every(([a, b]) => a && b), "AMBIGUOUS_MERGE");
    let isolated = version;
    for (const [a, b] of spans.sort((x, y) => y[1].start - x[1].start)) {
      isolated = isolated.slice(0, b.start) + a.text + isolated.slice(b.end);
    }
    let start = 0;
    let end = source.length;
    let nextEnd = isolated.length;
    while (start < end && start < nextEnd && source[start] === isolated[start]) start++;
    while (end > start && nextEnd > start && source[end - 1] === isolated[nextEnd - 1]) {
      end--;
      nextEnd--;
    }
    return { start, end, value: isolated.slice(start, nextEnd) };
  }).sort((a, b) => b.start - a.start);
  let end = source.length;
  let result = source;
  for (const op of operations) {
    requireThat(op.end <= end, "AMBIGUOUS_MERGE");
    result = result.slice(0, op.start) + op.value + result.slice(op.end);
    end = op.start;
  }
  return Buffer.from(result);
}
