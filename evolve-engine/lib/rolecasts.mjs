import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { canonical, isRecord, parseJSON, requireThat, sha256 } from "./canonical.mjs";
import { withLock } from "./store.mjs";

const SLOT = /^[1-9]\d{0,2}$/;
const ALIAS = /^[a-z][a-z0-9_-]{1,39}$/;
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

function normalizeSteps(input) {
  requireThat(Array.isArray(input) && input.length, "INVALID_STEPS");
  const steps = input.map(step => {
    fields(step, ["id", "stage", "role", "task", "worker", "mode", "instructions"]);
    const { stage, worker } = step;
    requireThat(Number.isSafeInteger(stage) && stage > 0, "INVALID_STAGE");
    const extras = optionalStrings(step, ["id", "instructions"]);
    if (extras.id) requireThat(/^[a-z0-9][a-z0-9_-]*$/.test(extras.id), "INVALID_STEP_ID");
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
function signature(steps) {
  const lanes = steps.map(step => ({ stage: step.stage, json: canonical(step) }));
  lanes.sort((a, b) => a.stage - b.stage || (a.json < b.json ? -1 : a.json > b.json ? 1 : 0));
  return sha256("[" + lanes.map(lane => lane.json).join(",") + "]");
}

const SPEC_FIELDS = ["name", "alias", "language", "summary", "topology", "steps"];
const SAVED_FIELDS = [...SPEC_FIELDS, "slot", "signature", "created_at", "updated_at", "last_used_at"];

function normalizeSpec(input, saved = false) {
  fields(input, saved ? SAVED_FIELDS : SPEC_FIELDS);
  const name = text(input.name);
  requireThat([...name].length <= 120, "INVALID_NAME");
  const extras = optionalStrings(input, ["alias", "language"]);
  if (extras.alias) requireThat(ALIAS.test(extras.alias), "INVALID_ALIAS");
  if (extras.language) requireThat(/^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2}$/i.test(extras.language), "INVALID_LANGUAGE");
  const steps = normalizeSteps(input.steps);
  const stages = new Set(steps.map(step => step.stage)).size;
  const inferred = stages === steps.length ? "pipeline" : stages === 1 ? "parallel" : "hybrid";
  const topology = input.topology === undefined ? inferred : text(input.topology);
  requireThat(["pipeline", "parallel", "hybrid"].includes(topology), "INVALID_TOPOLOGY");
  const summary = input.summary === undefined ? name : text(input.summary);
  return { name, ...extras, summary, topology, signature: signature(steps), steps };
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

  allocate(input, { slot, force = false } = {}) {
    return this.mutate((slots, now) => {
      const spec = normalizeSpec(input);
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

  get(ref) { return lookup(this.readSlots(), ref); }
  list() { return Object.values(this.readSlots()); }
  nextSlot() { return nextSlot(this.readSlots()); }

  recent(limit = 3) {
    requireThat(Number.isSafeInteger(limit) && limit >= 1 && limit <= 999, "INVALID_LIMIT");
    const all = Object.values(this.readSlots());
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

  findMatchingRolecast(steps) {
    const digest = signature(normalizeSteps(steps));
    const slots = this.readSlots();
    const rolecast = Object.values(slots).find(item => item.signature === digest) ?? null;
    return { matched: !!rolecast, rolecast, next_slot: nextSlot(slots) };
  }
}

export function parseRolecast(raw) {
  const empty = { matched: false, action: null, slot: null, alias: null, task: "", spec: "", raw };
  const match = raw.trim().match(/^[/／]all-in-1-swarm(?:[:：]\s*|\s+)(\S+)(?:\s+([\s\S]*))?$/);
  if (!match) return empty;
  const [, command, rest = ""] = match;
  const result = { ...empty, matched: true };
  if (command === "allocate-rolecast") {
    const prefix = rest.match(/^([+-]?\d+)(?:\s+|$)/);
    if (prefix && !SLOT.test(prefix[1])) return empty;
    return { ...result, action: "allocate", slot: prefix ? Number(prefix[1]) : null,
      spec: rest.slice(prefix?.[0].length ?? 0) };
  }
  if (command === "rolecast" || command === "rolecasts") return rest ? empty : { ...result, action: "list" };
  const remove = command === "deallocate-rolecast";
  const ref = remove ? rest : command.replace(/^rolecast-?/, "");
  if (SLOT.test(ref)) result.slot = Number(ref);
  else if ((remove || command.startsWith("rolecast-")) && ALIAS.test(ref)) result.alias = ref;
  else return empty;
  return { ...result, action: remove ? "deallocate" : "recall", task: remove ? "" : rest };
}
