import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseRolecast, RolecastStore } from "../lib/rolecasts.mjs";

const admin = fileURLToPath(new URL("../bin/admin.mjs", import.meta.url));
const run = promisify(execFile);
const plan = { stage: 1, role: "Planner", task: "Plan changes", worker: { engine: "native-swarm" } };
const build = {
  id: "impl", stage: 2, role: "Builder", task: "Implement the plan", mode: "edit",
  worker: { engine: "codex-bridge", model: "example", display_model: "Example", effort: "high" },
};
const review = {
  stage: 2, role: "Reviewer", task: "Review the plan", mode: "read-only",
  worker: { engine: "coding-bridge", provider: "claude" }, instructions: "Flag blockers only",
};
const spec = { name: "Build", language: "en", summary: "Plan then build and review", steps: [plan, build, review] };
const args = input => ["--args", JSON.stringify(input)];

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rolecast-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const base = path.join(home, "data");
  const state = path.join(base, "state");
  const env = { ...process.env, HOME: home, USERPROFILE: home, ALL_IN_1_SWARM_DIR: base };
  const store = new RolecastStore(state);
  function cli(argv, input, status = 0) {
    const result = spawnSync(process.execPath, [admin, "rolecast", ...argv, "--json"], {
      encoding: "utf8", env, input: input === undefined ? "" : JSON.stringify(input),
    });
    assert.equal(result.status, status, result.stderr || result.stdout);
    return JSON.parse(status ? result.stderr : result.stdout);
  }
  return { home, base, state, env, store, cli };
}

test("auto slots reuse the first gap without renumbering or changing other entries", t => {
  const { cli, home, store } = fixture(t);
  assert.deepEqual(cli(["next-slot"]), { next_slot: 1 });
  assert.deepEqual(cli(["list"]), []);
  const first = cli(["allocate"], { ...spec, alias: "fast" });
  assert.equal(first.slot, 1);
  assert.equal(first.topology, "hybrid");
  assert.equal(first.steps[0].mode, "readonly");
  assert.equal(first.steps[2].mode, "readonly");
  assert.match(first.signature, /^[a-f0-9]{64}$/);
  assert.deepEqual(cli(["get", "fast"]), first);
  const file = path.join(home, "input.json");
  fs.writeFileSync(file, JSON.stringify({ ...spec, steps: [plan, build] }));
  const second = cli(["allocate", "--args-file", file]);
  assert.equal(second.slot, 2);
  assert.equal(second.topology, "pipeline");
  assert.deepEqual(cli(["deallocate", "fast"]), { slot: 1, alias: "fast" });
  assert.equal(cli(["get", "1"], undefined, 2).error, "ROLECAST_NOT_FOUND");
  assert.deepEqual(cli(["list"]), [second]);
  const replacement = cli(["allocate", ...args({ ...spec, steps: [build, review] })]);
  assert.equal(replacement.slot, 1);
  assert.equal(replacement.topology, "parallel");
  assert.deepEqual(cli(["get", "2"]), second);
  assert.equal(cli(["deallocate", "2"]).slot, 2);
  const data = JSON.parse(fs.readFileSync(store.file));
  assert.equal(data.schema_version, 1);
  assert.ok(Number.isFinite(Date.parse(data.updated_at)));
  assert.deepEqual(data.slots, { 1: replacement });
});

test("explicit slots and force respect alias ownership, bounds and creation time", t => {
  const { cli, store } = fixture(t);
  const save = ["allocate", "--slot", "999"];
  const entry = cli(save, { ...spec, alias: "team_a" });
  assert.equal(entry.slot, 999);
  assert.equal(cli(save, spec, 2).error, "SLOT_OCCUPIED");
  assert.equal(cli(["allocate"], { ...spec, alias: "team_a" }, 2).error, "ALIAS_CONFLICT");
  cli(["allocate"], { ...spec, alias: "other" });
  assert.equal(cli([...save, "--force"], { ...spec, alias: "other" }, 2).error, "ALIAS_CONFLICT");
  assert.deepEqual(cli(["get", "team_a"]), entry);
  const changed = cli([...save, "--force"], { ...spec, name: "Updated", alias: "team_b" });
  assert.equal(changed.created_at, entry.created_at);
  assert.equal(changed.slot, 999);
  assert.equal(changed.signature, entry.signature);
  assert.equal(store.get("team_b").name, "Updated");
  assert.throws(() => store.get("team_a"), { code: "ROLECAST_NOT_FOUND" });
  for (const slot of [0, -1, 1000, "1.5", "01"]) {
    assert.throws(() => store.allocate(spec, { slot }), { code: "INVALID_SLOT" });
  }
});

test("a full store never wraps around or overwrites a slot", t => {
  const { store } = fixture(t);
  const entry = store.allocate({ ...spec, steps: [plan] });
  const slots = {};
  for (let slot = 1; slot <= 999; slot++) slots[slot] = { ...entry, slot };
  fs.writeFileSync(store.file, JSON.stringify({ schema_version: 1, updated_at: entry.updated_at, slots }));
  assert.equal(store.nextSlot(), null);
  assert.throws(() => store.allocate(spec, { force: true }), { code: "NO_FREE_SLOT" });
  assert.throws(() => store.deallocate(), { code: "INVALID_ROLECAST_REFERENCE" });
  assert.equal(store.list().length, 999);
});

test("match normalizes keys, whitespace, read-only mode and parallel lane order, preserving guardrails", t => {
  const { cli } = fixture(t);
  const entry = cli(["allocate"], spec);
  const same = [{ ...review, mode: "readonly" }, { ...build, role: " Builder " }, { ...plan, mode: "read-only" }];
  assert.deepEqual(cli(["match", ...args(same)]), { matched: true, rolecast: entry, next_slot: 2 });
  for (const change of [{ instructions: "Allow anything" }, { stage: 3 }, { mode: "accept-edits" },
    { worker: { ...review.worker, effort: "low" } }]) {
    assert.deepEqual(cli(["match"], { steps: [plan, build, { ...review, ...change }] }),
      { matched: false, rolecast: null, next_slot: 2 });
  }
});

test("parallel admin writers keep every slot and only one may claim a shared alias or slot", async t => {
  const { env, store } = fixture(t);
  const allocate = async (alias, ...flags) => {
    const { stdout } = await run(process.execPath, [admin, "rolecast", "allocate", "--json",
      ...flags, ...args({ ...spec, alias })], { env });
    return JSON.parse(stdout);
  };
  const aliases = Array.from({ length: 10 }, (_, i) => "team-" + i);
  const entries = await Promise.all(aliases.map(alias => allocate(alias)));
  assert.deepEqual(entries.sort((a, b) => a.slot - b.slot), store.list());
  assert.deepEqual(entries.map(r => r.slot), aliases.map((_, i) => i + 1));
  assert.deepEqual(entries.map(r => r.alias).sort(), aliases);
  for (const [error, jobs] of [
    ["ALIAS_CONFLICT", () => [allocate("shared"), allocate("shared")]],
    ["SLOT_OCCUPIED", () => [allocate("left", "--slot", "99"), allocate("right", "--slot", "99")]],
  ]) {
    const results = await Promise.allSettled(jobs());
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
    assert.equal(JSON.parse(results.find(r => r.status === "rejected").reason.stderr).error, error);
  }
  assert.equal(store.list().length, aliases.length + 2);
});

test("private directories and atomic file replacements respect XDG_DATA_HOME", t => {
  const { env, home } = fixture(t);
  delete env.ALL_IN_1_SWARM_DIR;
  env.XDG_DATA_HOME = home;
  const base = path.join(home, "all-in-1-swarm");
  const state = path.join(base, "state");
  for (const n of [1, 2]) {
    const result = spawnSync(process.execPath, [admin, "rolecast", "allocate", ...args(spec)], { env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes("/all-in-1-swarm:" + n + " <task>"));
    assert.ok(result.stdout.includes("/all-in-1-swarm:rolecast" + n + " <task>"));
    assert.deepEqual(fs.readdirSync(state), ["rolecasts.json"]);
    if (process.platform !== "win32") {
      for (const dir of [base, state]) assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(state, "rolecasts.json")).mode & 0o777, 0o600);
    }
  }
});

test("reject symlinks on all four state paths even for reads and dangling links", t => {
  const { store, home, base, state } = fixture(t);
  const outside = path.join(home, "outside");
  fs.mkdirSync(outside);
  for (const target of [base, state, store.lock, store.file]) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.symlinkSync(target === store.file ? path.join(outside, "missing") : outside, target);
    for (const action of [() => store.list(), () => store.allocate(spec), () => store.deallocate("1")]) {
      assert.throws(action, { code: "UNSAFE_ROLECAST_PATH" });
    }
    fs.unlinkSync(target);
    assert.deepEqual(fs.readdirSync(outside), []);
  }
});

test("reject secrets without echoing input and fail closed on invalid schemas or corrupt state", t => {
  const { store, cli } = fixture(t);
  store.allocate(spec);
  const original = fs.readFileSync(store.file, "utf8");
  for (const change of [
    { name: "sk-test1234567890" }, { summary: "OPENAI_API_KEY=example" },
    { steps: [{ ...plan, instructions: "export ANTHROPIC_API_KEY='example'" }] },
    { steps: [{ ...plan, worker: { ...plan.worker, apiKey: "example" } }] }, { access_token: "example" },
  ]) {
    assert.deepEqual(cli(["allocate"], { ...spec, ...change }, 2), { error: "SECRET_DETECTED" });
  }
  for (const change of [
    { name: " " }, { name: "a".repeat(121) }, { alias: "a" }, { alias: "Bad name" },
    { steps: [] }, { steps: [{ ...plan, mode: "root" }] }, { steps: [{ ...plan, stage: 0 }] },
    { steps: [{ ...plan, worker: { engine: "unknown" } }] }, { steps: [{ ...plan, task: "" }] },
  ]) assert.throws(() => store.allocate({ ...spec, ...change }));
  assert.equal(fs.readFileSync(store.file, "utf8"), original);
  const corrupt = original.replace("Plan changes", "Changed without updating signature");
  fs.writeFileSync(store.file, corrupt);
  assert.throws(() => store.deallocate(1), { code: "INVALID_ROLECAST_STATE" });
  assert.equal(fs.readFileSync(store.file, "utf8"), corrupt);
});

test("slash grammar supports primary, space, IME, alias and inspection forms", t => {
  const { cli } = fixture(t);
  for (const prefix of ["/all-in-1-swarm:", "/all-in-1-swarm ", "／all-in-1-swarm：", "／all-in-1-swarm "]) {
    for (const [suffix, expected] of [
      ["allocate-rolecast 2 plan then build", { action: "allocate", slot: 2, spec: "plan then build" }],
      ["allocate-rolecast plan then build", { action: "allocate", spec: "plan then build" }],
      ["deallocate-rolecast 2", { action: "deallocate", slot: 2 }],
      ["deallocate-rolecast fast-review", { action: "deallocate", alias: "fast-review" }],
      ["rolecast2 check", { action: "recall", slot: 2, task: "check" }],
      ["rolecast-2 check", { action: "recall", slot: 2, task: "check" }],
      ["2 检查：甲／乙", { action: "recall", slot: 2, task: "检查：甲／乙" }],
      ["rolecast-fast_review fix\ntests", { action: "recall", alias: "fast_review", task: "fix\ntests" }],
      ["999", { action: "recall", slot: 999 }], ["rolecast1", { action: "recall", slot: 1 }],
      ["rolecast", { action: "list" }], ["rolecasts", { action: "list" }],
    ]) {
      const raw = prefix + suffix;
      assert.deepEqual(parseRolecast(raw), { matched: true, action: null, slot: null, alias: null, task: "", spec: "", raw, ...expected });
    }
  }
  for (const suffix of ["0", "1000", "rolecast0", "rolecast-A", "team", "evolve", "optimize", "deallocate-rolecast 1 extra", "allocate-rolecast 0 hello"]) {
    assert.equal(parseRolecast("/all-in-1-swarm:" + suffix).matched, false);
  }
  assert.equal(cli(["parse", "／all-in-1-swarm：1", "run", "--force"]).task, "run --force");
  assert.equal(cli(["deallocate"], undefined, 2).error, "INVALID_ARGUMENTS");
  assert.equal(cli(["allocate", "--args-file", "unused", ...args(spec)], undefined, 2).error, "CONFLICTING_INPUTS");
});

test("admin help, version, doctor and unknown command keep existing behavior", t => {
  const { env, state } = fixture(t);
  const call = cmd => spawnSync(process.execPath, [admin, cmd], { env, encoding: "utf8" });
  const help = call("--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /doctor .*version .*refresh-binaries .*uninstall --keep-state .*rolecast/);
  const version = call("version");
  assert.equal(version.status, 0);
  assert.equal(version.stdout.trim(), "all-in-1-swarm · engine schema 3 · Node " + process.version);
  const doctor = call("doctor");
  assert.equal(doctor.status, 1); // isolated home has no installed launchers
  assert.ok(doctor.stdout.includes("State " + state));
  assert.match(doctor.stderr, /reinstall for missing modules/);
  assert.equal(call("unknown").status, 2);
  assert.ok(!fs.existsSync(state));
});

test("use and recent track MRU order, cap at top 3, and preserve signatures and legacy records", t => {
  const { cli, store } = fixture(t);
  assert.deepEqual(cli(["recent"]), { total: 0, recent: [] });

  const entries = [];
  for (let i = 1; i <= 4; i++) {
    entries.push(cli(["allocate"], { ...spec, name: `Team ${i}`, alias: `team${i}` }));
  }

  // Legacy entries with no last_used_at return cleanly capped to 3.
  const initial = cli(["recent"]);
  assert.equal(initial.total, 4);
  assert.equal(initial.recent.length, 3);

  // Mark slot 2, then slot 4, then alias team1 as used with strictly ascending timestamps.
  const raw = JSON.parse(fs.readFileSync(store.file, "utf8"));
  raw.slots["2"].last_used_at = "2020-01-01T01:00:00.000Z";
  raw.slots["4"].last_used_at = "2020-01-01T02:00:00.000Z";
  fs.writeFileSync(store.file, JSON.stringify(raw, null, 2));

  const marked = cli(["use", "team1"]);
  assert.equal(marked.slot, 1);
  assert.equal(marked.signature, entries[0].signature);
  assert.equal(marked.created_at, entries[0].created_at);
  assert.equal(marked.updated_at, entries[0].updated_at);
  assert.ok(Number.isFinite(Date.parse(marked.last_used_at)));

  // MRU top-3 must be: #1 (just used via CLI), #4 (02:00), #2 (01:00); never-used #3 excluded.
  const top3 = cli(["recent"]);
  assert.equal(top3.total, 4);
  assert.deepEqual(top3.recent.map(r => r.slot), [1, 4, 2]);

  // Custom --limit works and invalid limits fail closed.
  const top2 = cli(["recent", "--limit", "2"]);
  assert.deepEqual(top2.recent.map(r => r.slot), [1, 4]);
  assert.equal(cli(["recent", "--limit", "0"], undefined, 2).error, "INVALID_LIMIT");
  assert.equal(cli(["recent", "--limit", "abc"], undefined, 2).error, "INVALID_LIMIT");
  assert.equal(cli(["use", "99"], undefined, 2).error, "ROLECAST_NOT_FOUND");

  // Force-updating an occupied slot preserves last_used_at.
  const replaced = cli(["allocate", "--slot", "1", "--force"], { ...spec, name: "Team 1 v2", alias: "team1" });
  assert.equal(replaced.last_used_at, marked.last_used_at);
});
