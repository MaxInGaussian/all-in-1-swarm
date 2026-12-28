import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { canonical, isRecord, parseJSON, requireThat, sha256 } from "./canonical.mjs";
import { withLock } from "./store.mjs";

const SLOT = /^[1-9]\d{0,2}$/;
const ALIAS = /^[a-z][a-z0-9_-]{1,39}$/;
const SCOPES = ["swarm", "evolve", "optimize", "all"];
const SECRET_FIELD = /(?:key|secret|password|passwd|token|authorization|credential|cookie)$/i;
const SECRET_VALUE = /\b(?:sk-[\w-]+|gh[pousr]_[\w-]{12,}|github_pat_[\w-]+|xai-[\w-]{12,}|AIza[\w-]{20,}|AKIA[A-Z0-9]{16}|Bearer\s+[\w.-]+)|-----BEGIN [A-Z ]*PRIVATE KEY-----/i;
const SECRET_ASSIGNMENT = /(?:api[_-]?key|access[_-]?key|private[_-]?key|token|secret|password|passwd|authorization|credential|cookie)["']?\s*[:=]\s*\S/i;

function fields(value, allowed) {
  requireThat(isRecord(value), "INVALID_ROLECAST");
  for (const key of Object.keys(value)) {
    requireThat(!SECRET_FIELD.test(key), "SECRET_DETECTED");
    requireThat(allowed.includes(key), "UNKNOWN_ROLECAST_FIELD");
    if (typeof value[key] === "string") {
      requireThat(!SECRET_VALUE.test(value[key]) && !SECRET_ASSIGNMENT.test(value[key]), "SECRET_DETECTED");
    }
  }
}

function text(value) {
  requireThat(typeof value === "string" && value.trim(), "INVALID_ROLECAST_TEXT");
  return value.trim();
}

function optionalStrings(input, names) {
  const result = {};
  for (const name of names) {
    if (input[name] !== undefined) result[name] = text(input[name]);
  }
  return result;
}

function normalizeScope(value) {
  const scope = text(value).toLowerCase();
  requireThat(SCOPES.includes(scope), "INVALID_SCOPE");
  return scope;
}

function scopeMatches(entryScope, requestedScope) {
  if (!requestedScope || requestedScope === "all") return true;
  const effective = entryScope || "swarm";
  return effective === requestedScope || effective === "all";
}

function normalizeProfile(input) {
  if (input === undefined) return undefined;
  fields(input, ["slots", "research_mode", "verifier_seats"]);
  const profile = {};
  if (input.slots !== undefined) {
    requireThat(Number.isSafeInteger(input.slots) && input.slots >= 1 && input.slots <= 16, "INVALID_PROFILE");
    profile.slots = input.slots;
  }
  if (input.research_mode !== undefined) {
    const mode = text(input.research_mode);
    requireThat(["auto", "on-demand"].includes(mode), "INVALID_PROFILE");
    profile.research_mode = mode;
  }
  if (input.verifier_seats !== undefined) {
    requireThat(Number.isSafeInteger(input.verifier_seats) && input.verifier_seats >= 1 && input.verifier_seats <= 8, "INVALID_PROFILE");
    profile.verifier_seats = input.verifier_seats;
  }
  requireThat(Object.keys(profile).length > 0, "INVALID_PROFILE");
  return profile;
}

function normalizeSteps(input) {
  requireThat(Array.isArray(input) && input.length, "INVALID_STEPS");
  const steps = input.map(step => {
    fields(step, ["id", "stage", "role", "task", "worker", "mode", "instructions", "focus_metric"]);
    const { stage, worker } = step;
    requireThat(Number.isSafeInteger(stage) && stage > 0, "INVALID_STAGE");
    const extras = optionalStrings(step, ["id", "instructions", "focus_metric"]);
    if (extras.id) requireThat(/^[a-z0-9][a-z0-9_-]*$/.test(extras.id), "INVALID_STEP_ID");
    if (extras.focus_metric) requireThat([...extras.focus_metric].length <= 80, "INVALID_FOCUS_METRIC");
    const options = ["provider", "model", "display_model", "effort"];
    fields(worker, ["engine", ...options]);
    const engine = text(worker.engine);
    requireThat(["native-swarm", "codex-bridge", "coding-bridge"].includes(engine), "INVALID_ENGINE");
    let mode = step.mode === undefined ? "readonly" : text(step.mode);
    if (mode === "read-only") mode = "readonly";
    requireThat(["readonly", "accept-edits", "edit"].includes(mode), "INVALID_MODE");
    return {
      stage, role: text(step.role), task: text(step.task),
      worker: { engine, ...optionalStrings(worker, options) }, mode, ...extras,
    };
  });
  return steps.sort((a, b) => a.stage - b.stage);
}

// Lane order within a parallel stage is immaterial. Preserve it for display.
// Keep exact legacy digest when scope is "swarm" and profile is omitted so
// pre-existing rolecasts.json entries remain valid without migration.
function signature(steps, scope = "swarm", profile = undefined) {
  const lanes = steps.map(step => ({ stage: step.stage, json: canonical(step) }));
  lanes.sort((a, b) => a.stage - b.stage || (a.json < b.json ? -1 : a.json > b.json ? 1 : 0));
  const stepsPayload = "[" + lanes.map(lane => lane.json).join(",") + "]";
  if (scope === "swarm" && profile === undefined) {
    return sha256(stepsPayload);
  }
  const meta = canonical({ scope, ...(profile ? { profile } : {}) });
  return sha256(meta + ":" + stepsPayload);
}

const SPEC_FIELDS = ["name", "alias", "scope", "language", "summary", "topology", "profile", "steps"];
const SAVED_FIELDS = [...SPEC_FIELDS, "slot", "signature", "created_at", "updated_at", "last_used_at"];

function normalizeSpec(input, saved = false) {
  fields(input, saved ? SAVED_FIELDS : SPEC_FIELDS);
  const name = text(input.name);
  requireThat([...name].length <= 120, "INVALID_NAME");
  const scope = input.scope === undefined ? "swarm" : normalizeScope(input.scope);
  const extras = optionalStrings(input, ["alias", "language"]);
  if (extras.alias) requireThat(ALIAS.test(extras.alias), "INVALID_ALIAS");
  if (extras.language) requireThat(/^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2}$/i.test(extras.language), "INVALID_LANGUAGE");
  const profile = normalizeProfile(input.profile);
  const steps = normalizeSteps(input.steps);
  const stages = new Set(steps.map(step => step.stage)).size;
  const inferred = stages === steps.length ? "pipeline" : stages === 1 ? "parallel" : "hybrid";
  const topology = input.topology === undefined ? inferred : text(input.topology);
  requireThat(["pipeline", "parallel", "hybrid"].includes(topology), "INVALID_TOPOLOGY");
  const summary = input.summary === undefined ? name : text(input.summary);
  return {
    name, ...extras, scope, summary, topology,
    ...(profile ? { profile } : {}),
    signature: signature(steps, scope, profile), steps,
  };
}

function checkPath(file, directory) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  requireThat(!stat.isSymbolicLink() && (directory ? stat.isDirectory() : stat.isFile()), "UNSAFE_ROLECAST_PATH");
  return true;
}

function writeState(file, state) {
  const temp = path.join(path.dirname(file), ".rolecasts-" + randomUUID());
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(state, null, 2) + "\n");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    for (let attempt = 0; ; attempt++) {
      checkPath(file, false);
      try {
        fs.renameSync(temp, file);
        return;
      } catch (error) {
        if (process.platform !== "win32" || attempt >= 4 || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function nextSlot(slots) {
  for (let n = 1; n <= 999; n++) if (!Object.hasOwn(slots, n)) return n;
  return null;
}

function lookup(slots, ref) {
  requireThat((typeof ref === "string" || typeof ref === "number") &&
    (SLOT.test(ref) || ALIAS.test(ref)), "INVALID_ROLECAST_REFERENCE");
  const entry = SLOT.test(ref) ? slots[ref] : Object.values(slots).find(item => item.alias === ref);
  requireThat(entry, "ROLECAST_NOT_FOUND");
  return entry;
}

export class RolecastStore {
  constructor(stateDir) {
    this.stateDir = stateDir;
    this.file = path.join(stateDir, "rolecasts.json");
    this.lock = path.join(stateDir, "rolecasts.lock");
  }

  checkPaths(create = false) {
    for (const dir of [path.dirname(this.stateDir), this.stateDir]) {
      if (!checkPath(dir, true) && create) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        checkPath(dir, true);
      }
    }
    checkPath(this.lock, true);
    return checkPath(this.file, false);
  }

  readSlots() {
    if (!this.checkPaths()) return {};
    const fd = fs.openSync(this.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let data;
    try {
      data = parseJSON(fs.readFileSync(fd));
    } finally {
      fs.closeSync(fd);
    }
    fields(data, ["schema_version", "updated_at", "slots"]);
    requireThat(data.schema_version === 1 && isRecord(data.slots) && Number.isFinite(Date.parse(data.updated_at)),
      "INVALID_ROLECAST_STATE");
    const aliases = new Set();
    for (const [key, entry] of Object.entries(data.slots)) {
      const spec = normalizeSpec(entry, true);
      requireThat(SLOT.test(key) && entry.slot === Number(key) && entry.signature === spec.signature &&
        entry.topology === spec.topology && entry.summary === spec.summary &&
        (entry.scope === undefined || entry.scope === spec.scope) &&
        Number.isFinite(Date.parse(entry.created_at)) && Number.isFinite(Date.parse(entry.updated_at)) &&
        (entry.last_used_at === undefined || Number.isFinite(Date.parse(entry.last_used_at))),
        "INVALID_ROLECAST_STATE");
      requireThat(!aliases.has(spec.alias), "ALIAS_CONFLICT");
      if (spec.alias) aliases.add(spec.alias);
      data.slots[key] = { ...entry, ...spec };
    }
    return data.slots;
  }

  mutate(change) {
    this.checkPaths(true);
    return withLock(this.lock, () => {
      const slots = this.readSlots();
      const now = new Date().toISOString();
      const result = change(slots, now);
      writeState(this.file, { schema_version: 1, updated_at: now, slots });
      return result;
    }, { waitMs: 5000 });
  }

  allocate(input, { slot, force = false, scope } = {}) {
    return this.mutate((slots, now) => {
      let prepared = input;
      if (scope !== undefined) {
        const cliScope = normalizeScope(scope);
        requireThat(isRecord(input), "INVALID_ROLECAST");
        if (input.scope !== undefined) {
          requireThat(normalizeScope(input.scope) === cliScope, "ROLECAST_SCOPE_MISMATCH");
        }
        prepared = { ...input, scope: cliScope };
      }
      const spec = normalizeSpec(prepared);
      if (slot !== undefined) {
        requireThat((typeof slot === "string" || typeof slot === "number") && SLOT.test(slot), "INVALID_SLOT");
      }
      const n = slot === undefined ? nextSlot(slots) : Number(slot);
      requireThat(n !== null, "NO_FREE_SLOT");
      requireThat(!slots[n] || force === true, "SLOT_OCCUPIED");
      if (spec.alias) {
        requireThat(!Object.values(slots).some(item => item.slot !== n && item.alias === spec.alias), "ALIAS_CONFLICT");
      }
      const entry = {
        slot: n,
        ...spec,
        created_at: slots[n]?.created_at ?? now,
        updated_at: now,
        ...(slots[n]?.last_used_at ? { last_used_at: slots[n].last_used_at } : {}),
      };
      slots[n] = entry;
      return entry;
    });
  }

  edit(ref, patch = {}, { slot, force = false, scope } = {}) {
    return this.mutate((slots, now) => {
      const entry = lookup(slots, ref);
      fields(patch, SPEC_FIELDS);
      let cliScope;
      if (scope !== undefined) {
        cliScope = normalizeScope(scope);
        if (patch.scope !== undefined) {
          requireThat(normalizeScope(patch.scope) === cliScope, "ROLECAST_SCOPE_MISMATCH");
        }
      }
      requireThat(Object.keys(patch).length > 0 || slot !== undefined || cliScope !== undefined, "EMPTY_ROLECAST_EDIT");
      if (slot !== undefined) {
        requireThat((typeof slot === "string" || typeof slot === "number") && SLOT.test(slot), "INVALID_SLOT");
      }
      const merged = {
        name: entry.name,
        ...(entry.alias !== undefined ? { alias: entry.alias } : {}),
        scope: entry.scope ?? "swarm",
        ...(entry.language !== undefined ? { language: entry.language } : {}),
        summary: entry.summary,
        topology: entry.topology,
        ...(entry.profile !== undefined ? { profile: entry.profile } : {}),
        steps: entry.steps,
      };
      const clearable = new Set(["alias", "language", "profile", "topology"]);
      for (const [key, value] of Object.entries(patch)) {
        if (value === null && clearable.has(key)) delete merged[key];
        else merged[key] = value;
      }
      if (cliScope !== undefined) merged.scope = cliScope;
      if (patch.steps !== undefined && patch.topology === undefined) delete merged.topology;
      const spec = normalizeSpec(merged);
      const dest = slot === undefined ? entry.slot : Number(slot);
      if (dest !== entry.slot) {
        requireThat(!slots[dest] || force === true, "SLOT_OCCUPIED");
      }
      if (spec.alias) {
        requireThat(
          !Object.values(slots).some(item => item.slot !== entry.slot && item.slot !== dest && item.alias === spec.alias),
          "ALIAS_CONFLICT"
        );
      }
      const updated = {
        slot: dest,
        ...spec,
        created_at: entry.created_at,
        updated_at: now,
        ...(entry.last_used_at ? { last_used_at: entry.last_used_at } : {}),
      };
      if (dest !== entry.slot) delete slots[entry.slot];
      slots[dest] = updated;
      return updated;
    });
  }

  markUsed(ref) {
    return this.mutate((slots, now) => {
      const entry = lookup(slots, ref);
      const updated = { ...entry, last_used_at: now };
      slots[entry.slot] = updated;
      return updated;
    });
  }

  deallocate(ref) {
    return this.mutate(slots => {
      const { slot, alias } = lookup(slots, ref);
      delete slots[slot];
      return { slot, alias };
    });
  }

  get(ref, { scope } = {}) {
    const wanted = scope === undefined ? undefined : normalizeScope(scope);
    const entry = lookup(this.readSlots(), ref);
    if (wanted !== undefined) {
      requireThat(scopeMatches(entry.scope, wanted), "ROLECAST_SCOPE_MISMATCH");
    }
    return entry;
  }

  list({ scope } = {}) {
    const wanted = scope === undefined ? undefined : normalizeScope(scope);
    const all = Object.values(this.readSlots());
    return wanted === undefined ? all : all.filter(item => scopeMatches(item.scope, wanted));
  }

  nextSlot() { return nextSlot(this.readSlots()); }

  recent(limit = 3, { scope } = {}) {
    requireThat(Number.isSafeInteger(limit) && limit >= 1 && limit <= 999, "INVALID_LIMIT");
    const wanted = scope === undefined ? undefined : normalizeScope(scope);
    const all = Object.values(this.readSlots()).filter(item => wanted === undefined || scopeMatches(item.scope, wanted));
    all.sort((a, b) => {
      const aUsed = a.last_used_at ? Date.parse(a.last_used_at) : -Infinity;
      const bUsed = b.last_used_at ? Date.parse(b.last_used_at) : -Infinity;
      if (aUsed !== bUsed) return bUsed - aUsed;
      const aUpd = Date.parse(a.updated_at || a.created_at || "") || 0;
      const bUpd = Date.parse(b.updated_at || b.created_at || "") || 0;
      if (aUpd !== bUpd) return bUpd - aUpd;
      return a.slot - b.slot;
    });
    return { total: all.length, recent: all.slice(0, limit) };
  }

  findMatchingRolecast(input, { scope } = {}) {
    let steps, effectiveScope, profile;
    const cliScope = scope === undefined ? undefined : normalizeScope(scope);
    if (Array.isArray(input)) {
      steps = normalizeSteps(input);
      effectiveScope = cliScope ?? "swarm";
      profile = undefined;
    } else if (isRecord(input)) {
      steps = normalizeSteps(input.steps);
      const bodyScope = input.scope === undefined ? undefined : normalizeScope(input.scope);
      if (cliScope !== undefined && bodyScope !== undefined) {
        requireThat(bodyScope === cliScope, "ROLECAST_SCOPE_MISMATCH");
      }
      effectiveScope = cliScope ?? bodyScope ?? "swarm";
      profile = normalizeProfile(input.profile);
    } else {
      requireThat(false, "INVALID_STEPS");
    }
    const exactDigest = signature(steps, effectiveScope, profile);
    const allDigest = effectiveScope === "all" ? exactDigest : signature(steps, "all", profile);
    const slots = this.readSlots();
    const values = Object.values(slots);
    const rolecast = values.find(item => item.signature === exactDigest)
      ?? (allDigest !== exactDigest ? values.find(item => item.signature === allDigest) : null)
      ?? null;
    return { matched: !!rolecast, rolecast, next_slot: nextSlot(slots) };
  }
}

const ROLECAST_FLAG = /^(?:--|[\u2014\u2013])rolecast(?:=([\s\S]*))?$/i;

function parseRolecastTail({ empty, scope, command, rest, allowBareSlot, allowFlag }) {
  const result = { ...empty, matched: true, scope };
  if (command === "allocate-rolecast") {
    const prefix = rest.match(/^([+-]?\d+)(?:\s+|$)/);
    if (prefix && !SLOT.test(prefix[1])) return empty;
    return {
      ...result,
      action: "allocate",
      slot: prefix ? Number(prefix[1]) : null,
      spec: rest.slice(prefix?.[0].length ?? 0),
    };
  }
  if (command === "rolecast" || command === "rolecasts" || command === "list-rolecast" || command === "list-rolecasts") {
    return rest ? empty : { ...result, action: "list" };
  }
  if (command === "edit-rolecast") {
    if (!rest) return { ...result, action: "edit" };
    const tok = rest.match(/^(\S+)(?:\s+([\s\S]*))?$/);
    if (!tok) return empty;
    const rawRef = tok[1];
    const editSpec = tok[2] ?? "";
    const stripped = rawRef.replace(/^rolecast-?/, "");
    if (SLOT.test(stripped) && (rawRef === stripped || /^rolecast-?/.test(rawRef))) {
      return { ...result, action: "edit", slot: Number(stripped), spec: editSpec };
    }
    if ((rawRef === stripped || rawRef.startsWith("rolecast-")) && ALIAS.test(stripped)) {
      return { ...result, action: "edit", alias: stripped, spec: editSpec };
    }
    return empty;
  }
  if (command === "deallocate-rolecast") {
    if (SLOT.test(rest)) return { ...result, action: "deallocate", slot: Number(rest) };
    if (ALIAS.test(rest)) return { ...result, action: "deallocate", alias: rest };
    return empty;
  }
  if (allowFlag) {
    const flagMatch = command.match(ROLECAST_FLAG);
    if (flagMatch) {
      let ref = "";
      let task = rest;
      if (flagMatch[1] !== undefined) {
        ref = flagMatch[1];
      } else {
        const tok = rest.match(/^(\S+)(?:\s+([\s\S]*))?$/);
        if (!tok) return empty;
        ref = tok[1];
        task = tok[2] ?? "";
      }
      if (SLOT.test(ref)) return { ...result, action: "recall", slot: Number(ref), task };
      if (ALIAS.test(ref)) return { ...result, action: "recall", alias: ref, task };
      return empty;
    }
  }
  const hasPrefix = /^rolecast-?/.test(command);
  const ref = hasPrefix ? command.replace(/^rolecast-?/, "") : command;
  if (SLOT.test(ref) && (hasPrefix || allowBareSlot)) {
    return { ...result, action: "recall", slot: Number(ref), task: rest };
  }
  if (command.startsWith("rolecast-") && ALIAS.test(ref)) {
    return { ...result, action: "recall", alias: ref, task: rest };
  }
  return empty;
}

export function parseRolecast(raw) {
  const empty = { matched: false, scope: null, action: null, slot: null, alias: null, task: "", spec: "", raw };
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return empty;
  const scoped = trimmed.match(
    /^[/／](?:all-in-1-swarm(?:(?:\s*[:：]|-)\s*|\s+))?(evolve|optimize)(?:\s*([:：])\s*(\S+)|\s+(\S+))(?:\s+([\s\S]*))?$/i
  );
  if (scoped) {
    const scope = scoped[1].toLowerCase();
    const hasColon = Boolean(scoped[2]);
    return parseRolecastTail({
      empty,
      scope,
      command: scoped[3] || scoped[4],
      rest: scoped[5] ?? "",
      allowBareSlot: hasColon,
      allowFlag: !hasColon,
    });
  }
  const base = trimmed.match(/^[/／]all-in-1-swarm(?:\s*[:：]\s*|\s+)(\S+)(?:\s+([\s\S]*))?$/i);
  if (!base) return empty;
  return parseRolecastTail({
    empty,
    scope: "swarm",
    command: base[1],
    rest: base[2] ?? "",
    allowBareSlot: true,
    allowFlag: true,
  });
}
