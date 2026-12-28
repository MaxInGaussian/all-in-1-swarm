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
  for (const prefix of [
    "/all-in-1-swarm:", "/all-in-1-swarm :", "/all-in-1-swarm : ", "/all-in-1-swarm ",
    "／all-in-1-swarm：", "／all-in-1-swarm ：", "／all-in-1-swarm ",
  ]) {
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
      ["list-rolecast", { action: "list" }], ["list-rolecasts", { action: "list" }],
      ["edit-rolecast", { action: "edit" }],
      ["edit-rolecast 2", { action: "edit", slot: 2 }],
      ["edit-rolecast 2 switch reviewer", { action: "edit", slot: 2, spec: "switch reviewer" }],
      ["edit-rolecast rolecast2 switch reviewer", { action: "edit", slot: 2, spec: "switch reviewer" }],
      ["edit-rolecast fast_review switch reviewer", { action: "edit", alias: "fast_review", spec: "switch reviewer" }],
      ["edit-rolecast rolecast-fast_review switch reviewer", { action: "edit", alias: "fast_review", spec: "switch reviewer" }],
    ]) {
      const raw = prefix + suffix;
      assert.deepEqual(parseRolecast(raw), { matched: true, scope: "swarm", action: null, slot: null, alias: null, task: "", spec: "", raw, ...expected });
    }
  }
  for (const suffix of ["0", "1000", "rolecast0", "rolecast-A", "team", "evolve", "optimize", "deallocate-rolecast 1 extra", "allocate-rolecast 0 hello", "list-rolecast extra", "edit-rolecast 0 foo", "edit-rolecast 1000 foo", "edit-rolecast BadAlias foo"]) {
    assert.equal(parseRolecast("/all-in-1-swarm:" + suffix).matched, false);
  }
  // Evolve and Optimize scoped Rolecast grammar (colon, space-before-colon, legacy hyphen, short prefix, --rolecast flag, and IME)
  for (const mode of ["evolve", "optimize"]) {
    for (const prefix of [
      `/all-in-1-swarm:${mode}:`, `/all-in-1-swarm :${mode}:`, `/all-in-1-swarm :${mode} :`,
      `/all-in-1-swarm-${mode}:`, `/all-in-1-swarm-${mode} :`, `/${mode}:`, `/${mode} :`,
      `／all-in-1-swarm：${mode}：`, `／all-in-1-swarm ：${mode} ：`, `／all-in-1-swarm-${mode}：`, `／${mode}：`,
    ]) {
      for (const [suffix, expected] of [
        ["allocate-rolecast 2 Codex diff + Claude judge", { action: "allocate", slot: 2, spec: "Codex diff + Claude judge" }],
        ["allocate-rolecast Codex diff + Claude judge", { action: "allocate", spec: "Codex diff + Claude judge" }],
        ["deallocate-rolecast 2", { action: "deallocate", slot: 2 }],
        ["deallocate-rolecast fast-opt", { action: "deallocate", alias: "fast-opt" }],
        ["2 Improve latency", { action: "recall", slot: 2, task: "Improve latency" }],
        ["rolecast2 Improve latency", { action: "recall", slot: 2, task: "Improve latency" }],
        ["rolecast-fast_opt 降低延迟：p95", { action: "recall", alias: "fast_opt", task: "降低延迟：p95" }],
        ["5", { action: "recall", slot: 5 }],
        ["rolecast", { action: "list" }], ["rolecasts", { action: "list" }],
        ["list-rolecast", { action: "list" }], ["list-rolecasts", { action: "list" }],
        ["edit-rolecast", { action: "edit" }],
        ["edit-rolecast 2 bump slots", { action: "edit", slot: 2, spec: "bump slots" }],
        ["edit-rolecast fast_opt bump slots", { action: "edit", alias: "fast_opt", spec: "bump slots" }],
      ]) {
        const raw = prefix + suffix;
        assert.deepEqual(parseRolecast(raw), { matched: true, scope: mode, action: null, slot: null, alias: null, task: "", spec: "", raw, ...expected });
      }
    }
    for (const prefix of [`/all-in-1-swarm:${mode} `, `/all-in-1-swarm-${mode} `, `/${mode} `]) {
      assert.deepEqual(parseRolecast(prefix + "--rolecast 3 Speed up parser"), {
        matched: true, scope: mode, action: "recall", slot: 3, alias: null, task: "Speed up parser", spec: "", raw: prefix + "--rolecast 3 Speed up parser",
      });
      assert.deepEqual(parseRolecast(prefix + "--rolecast=fast-opt Speed up parser"), {
        matched: true, scope: mode, action: "recall", slot: null, alias: "fast-opt", task: "Speed up parser", spec: "", raw: prefix + "--rolecast=fast-opt Speed up parser",
      });
      assert.deepEqual(parseRolecast(prefix + "—rolecast 3"), {
        matched: true, scope: mode, action: "recall", slot: 3, alias: null, task: "", spec: "", raw: prefix + "—rolecast 3",
      });
      assert.deepEqual(parseRolecast(prefix + "rolecast2 Speed up"), {
        matched: true, scope: mode, action: "recall", slot: 2, alias: null, task: "Speed up", spec: "", raw: prefix + "rolecast2 Speed up",
      });
      assert.deepEqual(parseRolecast(prefix + "allocate-rolecast 4 Codex + Claude"), {
        matched: true, scope: mode, action: "allocate", slot: 4, alias: null, task: "", spec: "Codex + Claude", raw: prefix + "allocate-rolecast 4 Codex + Claude",
      });
      assert.deepEqual(parseRolecast(prefix + "rolecasts"), {
        matched: true, scope: mode, action: "list", slot: null, alias: null, task: "", spec: "", raw: prefix + "rolecasts",
      });
      // Natural goals starting with a number, subcommand, or "rolecast <word>" must NOT hijack normal evolve/optimize runs.
      for (const nonRolecast of ["2 stages of caching", "status --run evo-1", "rolecast tuning", "--rolecast 0 foo", "--rolecast"]) {
        assert.equal(parseRolecast(prefix + nonRolecast).matched, false, prefix + nonRolecast);
      }
    }
    for (const bad of ["0", "1000", "status", "rolecast-A"]) {
      assert.equal(parseRolecast(`/all-in-1-swarm:${mode}:${bad}`).matched, false);
    }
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

test("scoped Rolecasts support evolve/optimize/all, profile, focus_metric, and legacy rolecasts.json compatibility", t => {
  const { cli, store, env } = fixture(t);
  // 1. Legacy v2.0.0 rolecasts.json without explicit `scope` field loads cleanly with exact legacy signature.
  const legacySwarm = cli(["allocate"], { ...spec, alias: "legacy_swarm" });
  assert.equal(legacySwarm.scope, "swarm");
  const disk = JSON.parse(fs.readFileSync(store.file, "utf8"));
  delete disk.slots["1"].scope;
  fs.writeFileSync(store.file, JSON.stringify(disk, null, 2));
  const reloaded = cli(["get", "1"]);
  assert.equal(reloaded.scope, "swarm");
  assert.equal(reloaded.signature, legacySwarm.signature);

  // 2. Allocate evolve, optimize, and cross-mode ("all") Rolecasts with profile and focus_metric.
  const evolveSpec = {
    name: "Evolve Core",
    alias: "evo_core",
    summary: "Codex rewrite + Neon pareto + Claude blind verifier",
    profile: { slots: 2, research_mode: "on-demand", verifier_seats: 1 },
    steps: [
      { stage: 1, role: "structural_rewrite", task: "Architectural rewrites", mode: "edit", worker: { engine: "codex-bridge", effort: "high" } },
      { stage: 1, role: "pareto_explore", focus_metric: "latency_p95", task: "Explore latency frontier", mode: "edit", worker: { engine: "native-swarm", display_model: "Gemini 4 Neon (High)" } },
      { stage: 2, role: "verifier", task: "Blind vote", mode: "readonly", worker: { engine: "coding-bridge", provider: "claude-oauth" }, instructions: "Flag invariant regressions only" },
    ],
  };
  const optSpec = {
    name: "Optimize Tight",
    alias: "opt_tight",
    scope: "optimize",
    summary: "Surgical diff + blind judge",
    profile: { slots: 1, research_mode: "on-demand" },
    steps: [
      { stage: 1, role: "reflective_diff", task: "Focused diff", mode: "edit", worker: { engine: "codex-bridge", effort: "high" } },
      { stage: 2, role: "verifier", task: "Blind vote", mode: "readonly", worker: { engine: "coding-bridge", provider: "claude-oauth" } },
    ],
  };
  const sharedSpec = {
    name: "Shared Duo",
    alias: "shared_duo",
    scope: "all",
    summary: "Works in Swarm, Evolve, and Optimize",
    steps: [plan, build],
  };

  const evo = cli(["allocate", "--scope", "evolve"], evolveSpec);
  assert.equal(evo.slot, 2);
  assert.equal(evo.scope, "evolve");
  assert.deepEqual(evo.profile, { slots: 2, research_mode: "on-demand", verifier_seats: 1 });
  assert.equal(evo.steps[1].focus_metric, "latency_p95");
  // Non-JSON display shows scope-specific recall hints.
  const humanOpt = spawnSync(process.execPath, [admin, "rolecast", "allocate", ...args(optSpec)], { env, encoding: "utf8" });
  assert.equal(humanOpt.status, 0, humanOpt.stderr);
  assert.ok(humanOpt.stdout.includes("/all-in-1-swarm:optimize:3 <goal>"));
  assert.ok(humanOpt.stdout.includes("/all-in-1-swarm:optimize:rolecast3 <goal>"));

  const shared = cli(["allocate"], sharedSpec);
  assert.equal(shared.slot, 4);
  assert.equal(shared.scope, "all");

  // 3. Scoped list, recent, get, and match isolate swarm vs evolve vs optimize while including "all".
  assert.deepEqual(cli(["list", "--scope", "swarm"]).map(r => r.slot), [1, 4]);
  assert.deepEqual(cli(["list", "--scope", "evolve"]).map(r => r.slot), [2, 4]);
  assert.deepEqual(cli(["list", "--scope", "optimize"]).map(r => r.slot), [3, 4]);
  assert.deepEqual(cli(["list"]).map(r => r.slot), [1, 2, 3, 4]);

  assert.equal(cli(["recent", "--scope", "evolve"]).total, 2);
  assert.equal(cli(["recent", "--scope", "optimize"]).total, 2);
  cli(["use", "evo_core"]);
  assert.deepEqual(cli(["recent", "--scope", "evolve"]).recent.map(r => r.slot), [2, 4]);

  assert.equal(cli(["get", "2", "--scope", "evolve"]).slot, 2);
  assert.equal(cli(["get", "4", "--scope", "optimize"]).slot, 4);
  assert.equal(cli(["get", "1", "--scope", "evolve"], undefined, 2).error, "ROLECAST_SCOPE_MISMATCH");
  assert.equal(cli(["get", "2", "--scope", "optimize"], undefined, 2).error, "ROLECAST_SCOPE_MISMATCH");
  assert.equal(cli(["allocate", "--scope", "evolve"], optSpec, 2).error, "ROLECAST_SCOPE_MISMATCH");

  // 4. Scoped match checks steps + profile + scope (and also matches identical "all" templates).
  assert.equal(cli(["match", "--scope", "evolve"], { steps: evolveSpec.steps, profile: evolveSpec.profile }).matched, true);
  assert.equal(cli(["match", "--scope", "optimize"], { steps: evolveSpec.steps, profile: evolveSpec.profile }).matched, false);
  assert.equal(cli(["match", "--scope", "evolve"], { steps: evolveSpec.steps, profile: { slots: 4 } }).matched, false);
  assert.equal(cli(["match", "--scope", "evolve"], { steps: sharedSpec.steps }).rolecast.slot, 4);

  // 5. Tampering with scope or profile invalidates signature fail-closed; invalid profile/scope fail closed.
  assert.equal(cli(["allocate", "--scope", "bogus"], spec, 2).error, "INVALID_SCOPE");
  assert.equal(cli(["allocate"], { ...evolveSpec, profile: { slots: 0 } }, 2).error, "INVALID_PROFILE");
  assert.equal(cli(["allocate"], { ...evolveSpec, profile: { research_mode: "bogus" } }, 2).error, "INVALID_PROFILE");
  assert.equal(cli(["allocate"], { ...evolveSpec, profile: {} }, 2).error, "INVALID_PROFILE");

  const tampered = JSON.parse(fs.readFileSync(store.file, "utf8"));
  tampered.slots["2"].scope = "optimize";
  fs.writeFileSync(store.file, JSON.stringify(tampered, null, 2));
  assert.throws(() => store.list(), { code: "INVALID_ROLECAST_STATE" });
});

test("edit updates saved Rolecasts in place or across slots, preserves history, and reports occupancy in list", t => {
  const { cli, env } = fixture(t);
  const first = cli(["allocate"], { ...spec, alias: "orig" });
  const used = cli(["use", "1"]);
  const second = cli(["allocate"], { ...spec, name: "Second", alias: "second", steps: [plan] });

  // 1. In-place partial patch preserves created_at, last_used_at, steps, and updates name/summary.
  const edited = cli(["edit", "orig", ...args({ name: "Build v2", summary: "Updated summary" })]);
  assert.equal(edited.slot, 1);
  assert.equal(edited.alias, "orig");
  assert.equal(edited.name, "Build v2");
  assert.equal(edited.summary, "Updated summary");
  assert.equal(edited.created_at, first.created_at);
  assert.equal(edited.last_used_at, used.last_used_at);
  assert.equal(edited.signature, first.signature);

  // 2. Editing steps re-infers topology (hybrid -> pipeline) and recomputes signature.
  const retopologized = cli(["edit", "1", ...args({ steps: [plan, build] })]);
  assert.equal(retopologized.topology, "pipeline");
  assert.notEqual(retopologized.signature, first.signature);

  // 3. Updating scope via CLI flag without JSON body works, and null clears optional alias/profile.
  const scoped = cli(["edit", "1", "--scope", "all"]);
  assert.equal(scoped.scope, "all");
  const cleared = cli(["edit", "1", ...args({ alias: null })]);
  assert.equal(cleared.alias, undefined);
  assert.equal(cli(["get", "orig"], undefined, 2).error, "ROLECAST_NOT_FOUND");

  // 4. Moving to a free slot frees the old slot; moving to an occupied slot requires --force.
  assert.equal(cli(["edit", "1", "--slot", "2"], undefined, 2).error, "SLOT_OCCUPIED");
  const moved = cli(["edit", "1", "--slot", "5"]);
  assert.equal(moved.slot, 5);
  assert.equal(moved.last_used_at, used.last_used_at);
  assert.equal(cli(["get", "1"], undefined, 2).error, "ROLECAST_NOT_FOUND");
  assert.equal(cli(["get", "5"]).name, "Build v2");

  // 5. Alias conflict, secret detection, scope mismatch, and empty edit fail closed.
  assert.equal(cli(["edit", "5", ...args({ alias: "second" })], undefined, 2).error, "ALIAS_CONFLICT");
  assert.equal(cli(["edit", "5", ...args({ name: "sk-leak1234567890" })], undefined, 2).error, "SECRET_DETECTED");
  assert.equal(cli(["edit", "5", "--scope", "evolve", ...args({ scope: "optimize" })], undefined, 2).error, "ROLECAST_SCOPE_MISMATCH");
  assert.equal(cli(["edit", "5", ...args({})], undefined, 2).error, "EMPTY_ROLECAST_EDIT");
  assert.equal(cli(["edit", "99", ...args({ name: "Missing" })], undefined, 2).error, "ROLECAST_NOT_FOUND");
  assert.equal(second.slot, 2);

  // 6. Non-JSON list output reports occupied slots and next free slot (#1 since slot 1 moved to 5).
  const humanList = spawnSync(process.execPath, [admin, "rolecast", "list"], { env, encoding: "utf8" });
  assert.equal(humanList.status, 0, humanList.stderr);
  assert.ok(humanList.stdout.includes("#2 (second)"));
  assert.ok(humanList.stdout.includes("#5 [all]"));
  assert.ok(humanList.stdout.includes("2 occupied · next free slot: #1"));
});
