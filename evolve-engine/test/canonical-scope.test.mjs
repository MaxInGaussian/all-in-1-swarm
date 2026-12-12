import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { SCALE, canonical, divide, exp, fixed, fromQ, hash, ln, normalize, parseJSON, sha256, sqrt, toQ,
  weightedDraw } from "../lib/canonical.mjs";
import { ambiguity, modeDefaults } from "../lib/contract.mjs";
import { changedBytes, editScript, unified } from "../lib/diff.mjs";
import { blocks, inspectChanges, mergeFile, parseConfig, unitContents, validateScope } from "../lib/scope.mjs";
import { capture, inventoryPaths, materialize, outsideRepo, relativePath } from "../lib/snapshot.mjs";
import { answers, temp, unit } from "./fixtures.mjs";

test("canonical JSON uses UTF-8 key order, exact types, and rejects ambiguous data", () => {
  const encoded = '{"10":10,"2":2,"a":[true,null,"é"],"é":"漢"}';
  assert.equal(canonical({ é: "漢", 2: 2, a: [true, null, "é"], 10: 10 }), encoded);
  assert.equal(canonical(parseJSON(encoded)), encoded);
  assert.equal(hash("a", { y: 2, x: 1 }), hash("a", { x: 1, y: 2 }));
  assert.notEqual(hash("a", 1), hash("b", 1));
  assert.equal(parseJSON('{"__proto__":1}').__proto__, 1);
  assert.throws(() => parseJSON('{"a":1,"\\u0061":2}'), { code: "DUPLICATE_KEY" });
  assert.throws(() => parseJSON(Buffer.from([255])), { code: "INVALID_UTF8" });
  assert.throws(() => canonical({ n: 1.2 }), { code: "INVALID_CANONICAL_VALUE" });
  assert.throws(() => canonical("\uD800"), { code: "INVALID_UNICODE" });
  assert.equal(parseJSON("1.230e-2", { decimals: true }).text, "1.230e-2");
});

test("fixed-point math quantizes signed half ties and normalizes exact decimal bounds", () => {
  assert.equal(divide(-3n, 2n), -2n);
  assert.equal(toQ(fixed("0.0000005")), 1);
  assert.equal(toQ(fixed("-0.0000005")), -1);
  assert.equal(toQ(fromQ(999999)), 999999);
  assert.equal(sqrt(fixed("2.25")), fixed("1.5"));
  assert.equal(toQ(sqrt(fixed(2))), 1414214);
  assert.equal(toQ(exp(SCALE)), 2718282);
  assert.equal(toQ(exp(-SCALE)), 367879);
  assert.equal(toQ(ln(fixed(2))), 693147);
  assert.equal(toQ(ln(exp(fixed("0.125")))), 125000);
  assert.equal(normalize("12.5", "10", "20"), 250000);
  assert.equal(normalize("12.5", "10", "20", "min"), 750000);
  assert.equal(normalize("0.0000005", "0", "1"), 1);
  assert.throws(() => normalize("21", "10", "20"), { code: "OUT_OF_BOUNDS" });
  assert.throws(() => ln(0n), { code: "LOG_DOMAIN" });
  assert.throws(() => sqrt(-1n), { code: "SQRT_DOMAIN" });
});

test("PRNG draw is domain-separated, deterministic, and independent of weight insertion order", () => {
  const weights = { z: fromQ(700000), a: fromQ(300000), zero: 0n };
  const seed = "b".repeat(64);
  const picks = Array.from({ length: 8 }, (_, n) => weightedDraw(weights, seed, `ticket-${n}`, "parent", 2));
  assert.deepEqual(picks, ["z", "z", "a", "z", "z", "z", "a", "a"]);
  assert.deepEqual(picks, Array.from({ length: 8 }, (_, n) =>
    weightedDraw({ zero: 0n, a: weights.a, z: weights.z }, seed, `ticket-${n}`, "parent", 2)));
  assert.notDeepEqual(picks, Array.from({ length: 8 }, (_, n) => weightedDraw(weights, seed, `ticket-${n}`, "other", 2)));
  assert.throws(() => weightedDraw({ zero: 0n }, seed, "ticket", "parent"), { code: "INVALID_WEIGHTS" });
});

test("Socratic gate accepts the inclusive global and evaluation ceilings and prioritizes prerequisites", () => {
  const rated = changes => answers().map(item => ({ ...item, halfPoints: changes[item.dimension + item.item] ?? 2 }));
  const boundary = { G0: 0, S3: 1, E1: 0, I2: 1 };
  const result = ambiguity(rated(boundary));
  assert.equal(result.total, 200000);
  assert.equal(result.dimensions.E, 250000);
  assert.equal(result.passed, true);
  assert.equal(result.next, null);
  assert.equal(ambiguity(rated({ ...boundary, G1: 1 })).passed, false);
  const evalLimit = ambiguity(rated({ E1: 0, E3: 1 }));
  assert.equal(evalLimit.total, 112500);
  assert.equal(evalLimit.dimensions.E, 375000);
  assert.equal(evalLimit.passed, false);
  assert.deepEqual(evalLimit.next, { dimension: "E", item: 1, prerequisite: null });
  assert.deepEqual(ambiguity(rated({ ...boundary, S0: 1, E0: 0 })).next,
    { dimension: "S", item: 0, prerequisite: "baseline" });
  assert.equal(ambiguity(rated({ E2: 1 })).next.prerequisite, "fidelity and feasible budget");
  assert.throws(() => ambiguity([...answers(), answers()[0]]), { code: "INVALID_INTERVIEW" });
  assert.throws(() => ambiguity([{ ...answers()[0], evidence: [" "] }]), { code: "INVALID_INTERVIEW" });
  assert.equal(modeDefaults("evolve").attempts, 32);
  assert.equal(modeDefaults("optimize").attempts, 16);
  assert.equal(modeDefaults("optimize").profile.research, false);
});

test("raw-byte snapshots agree for Git and non-Git projects and preserve executable modes", t => {
  const root = temp(t);
  const git = path.join(root, "git");
  const plain = path.join(root, "plain");
  const out = path.join(root, "out");
  for (const directory of [git, plain, out]) fs.mkdirSync(directory);
  execFileSync("git", ["init", "-q", git]);
  for (const directory of [git, plain]) {
    fs.mkdirSync(path.join(directory, "bin"));
    fs.writeFileSync(path.join(directory, "bin", "run"), "#!/bin/sh\r\nexit 0", { mode: 0o755 });
    fs.writeFileSync(path.join(directory, "unlisted"), "ignored by the frozen inventory");
  }
  execFileSync("git", ["-C", git, "add", "bin/run"]);
  const frozen = capture(git, ["bin/run", "missing"], { optional: ["missing"] });
  assert.deepEqual(frozen.entries, capture(plain, ["bin/run"]).entries);
  materialize(out, frozen.entries, id => frozen.blobs.get(id));
  assert.equal(capture(out, ["bin/run"], { strict: true }).hash, frozen.hash);
  assert.equal(fs.readFileSync(path.join(out, "bin", "run"), "utf8"), "#!/bin/sh\r\nexit 0");
  assert.equal(fs.statSync(path.join(out, "bin", "run")).mode & 0o777, 0o755);
  assert.throws(() => capture(plain, ["bin/run"], { strict: true }), { code: "OUT_OF_SCOPE_FILE" });
  assert.throws(() => materialize(out, frozen.entries, () => Buffer.from("bad")), { code: "CORRUPT_BLOB" });
});

test("snapshot paths reject traversal, collisions, symlink operands, and symlink ancestors", t => {
  const root = temp(t);
  const project = path.join(root, "repo");
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, "safe"), "safe");
  fs.symlinkSync(path.join(project, "safe"), path.join(project, "link"));
  fs.symlinkSync(project, path.join(root, "alias"));
  fs.symlinkSync(root, path.join(project, "dir-link"));
  assert.throws(() => capture(project, ["link"]), { code: "UNSAFE_FILE" });
  assert.throws(() => capture(project, ["dir-link/alias/safe"]), { code: "UNSAFE_FILE" });
  const frozen = capture(project, ["safe"]);
  const [file, mode, size, digest] = frozen.entries[0];
  assert.equal(file, "safe");
  assert.throws(() => materialize(project, [["dir-link/out", mode, size, digest]], id => frozen.blobs.get(id)),
    { code: "UNSAFE_FILE" });
  assert.throws(() => outsideRepo(project, path.join(root, "alias", "nested")), { code: "STATE_DIR_IN_PROJECT" });
  for (const invalid of ["../file", "/file", "a/./b", "C:/file", "a\\b"]) {
    assert.throws(() => relativePath(invalid), { code: "INVALID_PATH" });
  }
  for (const files of [["Code/a", "code/b"], ["É", "E\u0301"], ["a", "a/b"], ["a", "a"]]) {
    assert.throws(() => inventoryPaths(files), { code: "PATH_COLLISION" });
  }
});

function inspect(scope, before, after, options) {
  const blobs = new Map();
  const entries = tree => Object.entries(tree).map(([file, contents]) => {
    const [body, mode = 0o644] = Array.isArray(contents) ? contents : [contents];
    const bytes = Buffer.from(body);
    const digest = sha256(bytes);
    blobs.set(digest, bytes);
    return [file, mode, bytes.length, digest];
  });
  return inspectChanges(scope, entries(before), entries(after), id => blobs.get(id), options);
}

test("whole files enforce their operation, mode, and permitted-unit boundary", () => {
  const scope = [
    unit("update", "a"), unit("create", "b", { operations: ["create"] }),
    unit("delete", "c", { operations: ["delete"] }),
  ];
  const before = { a: "old", c: "remove" };
  const after = { a: "new", b: ["#!/bin/sh\n", 0o755] };
  const result = inspect(scope, before, after, { newModes: { b: 0o755 } });
  assert.deepEqual(result.files.map(file => file.op), ["replace", "create", "delete"]);
  assert.deepEqual(result.units, ["create", "delete", "update"]);
  assert.throws(() => inspect(scope, before, after), { code: "OUT_OF_SCOPE" });
  assert.throws(() => inspect(scope, before, { ...before, unknown: "x" }), { code: "OUT_OF_SCOPE" });
  assert.throws(() => inspect(scope, before, { ...before, a: ["new", 0o755] }), { code: "OUT_OF_SCOPE" });
  assert.throws(() => inspect(scope, before, { ...before, a: "new" }, { permitted: ["create"] }), { code: "OUT_OF_SCOPE" });
});

test("EVOLVE-BLOCK scope preserves marker lines, unlisted blocks and surrounding text", () => {
  const marker = body => `# EVOLVE-BLOCK-START\n${body}\n# EVOLVE-BLOCK-END\n`;
  const original = `header\n${marker("one")}${marker("two")}footer\n`;
  const scope = [unit("first", "prompt", { kind: "block", media: "prompt", block: 0 })];
  const after = original.replace("one", "changed");
  assert.deepEqual(inspect(scope, { prompt: original }, { prompt: after }).units, ["first"]);
  assert.deepEqual(blocks(after).map(block => block.text), ["changed\n", "two\n"]);
  const bytes = Buffer.from(original);
  assert.equal(unitContents(scope, [["prompt", 0o644, bytes.length, sha256(bytes)]], () => bytes).get("first").toString(), "one\n");
  for (const mutation of [after.replace("header", "lost"), after.replace("two", "changed"), after.replace("# EVOLVE-BLOCK-END", " # EVOLVE-BLOCK-END")]) {
    assert.throws(() => inspect(scope, { prompt: original }, { prompt: mutation }), { code: "OUT_OF_SCOPE" });
  }
  assert.throws(() => blocks("# EVOLVE-BLOCK-START\n# EVOLVE-BLOCK-START\n"), { code: "INVALID_BLOCK_MARKERS" });
});

test("typed config guards edit declared JSON, TOML and YAML paths while preserving other source", () => {
  const cases = [
    ["json", '{"service":{"rate":1,"name":"old"},"fixed":true}', '"rate":1', '"rate":2'],
    ["toml", '[service]\nrate = 1 # preserve\nname = "old"\n', "rate = 1", "rate = 2"],
    ["yaml", 'service:\n  rate: 1 # preserve\n  name: "old"\n', "rate: 1", "rate: 2"],
  ];
  for (const [media, source, from, to] of cases) {
    const scope = [unit("rate", "config", { kind: "key", media, key: ["service", "rate"] })];
    const after = source.replace(from, to);
    assert.deepEqual(inspect(scope, { config: source }, { config: after }).units, ["rate"]);
    assert.throws(() => inspect(scope, { config: source }, { config: after.replace("old", "new") }), { code: "OUT_OF_SCOPE" });
  }
  const key = (id, operations = ["replace"]) => unit(id, "config", { kind: "key", media: "json", key: [id], operations });
  assert.deepEqual(inspect([key("b", ["create", "delete"])], { config: '{"a":1}' }, { config: '{"a":1,"b":false}' }).units, ["b"]);
  assert.deepEqual(inspect([key("b", ["create", "delete"])], { config: '{"a":1,"b":false}' }, { config: '{"a":1}' }).units, ["b"]);
  assert.equal(mergeFile([key("a"), key("b")], Buffer.from('{"a":1,"b":2}'),
    Buffer.from('{"a":3,"b":2}'), Buffer.from('{"a":1,"b":4}'), ["a"], ["b"]).toString(), '{"a":3,"b":4}');
  assert.throws(() => validateScope([key("a"), { ...key("child"), key: ["a", "child"] }]), { code: "OVERLAPPING_UNITS" });
  for (const [media, source] of [["toml", "[[service]]\nx = 1\n"], ["toml", "x = [1, 2]\n"],
    ["yaml", "service: &anchor\n  x: 1\n"], ["yaml", "x: |\n  text\n"], ["yaml", "x:\n  - value\n"]]) {
    assert.throws(() => parseConfig(source, media), { code: "UNSUPPORTED_CONFIG_SYNTAX" });
  }
});

test("canonical diffs preserve CRLF, the missing final newline, and deterministic hunk boundaries", () => {
  const before = Buffer.from("a\r\nb");
  const after = Buffer.from("a\r\nc");
  assert.equal(changedBytes(editScript(before, after)), 2);
  assert.equal(unified([{ path: "p", before, after }]),
    "--- a/p\n+++ b/p\n@@ -1,2 +1,2 @@\n a\r\n-b\n\\ No newline at end of file\n+c\n\\ No newline at end of file\n");
  const original = Array.from({ length: 18 }, (_, i) => `line-${i}\n`).join("");
  const files = [
    { path: "z", before: null, after: Buffer.from("new\n") },
    { path: "a", before: Buffer.from(original), after: Buffer.from(original.replace("line-2\n", "x\n")
      .replace("line-8\n", "y\n").replace("line-16\n", "z\n")) },
  ];
  const diff = unified(files);
  assert.equal(diff, unified([...files].reverse()));
  assert.match(diff, /^--- a\/a/);
  assert.deepEqual(diff.match(/^@@.*@@$/gm), ["@@ -1,12 +1,12 @@", "@@ -14,5 +14,5 @@", "@@ -0,0 +1,1 @@"]);
});
