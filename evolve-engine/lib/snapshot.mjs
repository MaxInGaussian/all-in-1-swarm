import fs from "node:fs";
import path from "node:path";
import { EngineError, canonical, compare, hash, isHash, isNatural, requireThat, sha256, sorted, utf8 } from "./canonical.mjs";

export function relativePath(value) {
  requireThat(typeof value === "string" && value.length > 0 &&
    !/[\\\x00-\x1f\uD800-\uDFFF]/u.test(value) && !/^[A-Za-z]:/.test(value) &&
    value.split("/").every(part => part && part !== "." && part !== ".."),
  "INVALID_PATH", String(value));
  return value;
}

/** Refuse symlink traversal even for a missing path's existing ancestors. */
export function localPath(root, relative) {
  let current = root;
  const parts = relativePath(relative).split("/");
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat) requireThat(!stat.isSymbolicLink() &&
      (i === parts.length - 1 ? stat.isFile() : stat.isDirectory()), "UNSAFE_FILE", relative, 3);
  }
  return current;
}

export function inventoryPaths(values) {
  requireThat(Array.isArray(values), "INVALID_INVENTORY");
  const paths = sorted(values.map(relativePath));
  const seen = new Map();
  for (const file of paths) {
    const segments = file.split("/");
    for (let i = 1; i <= segments.length; i++) {
      const prefix = segments.slice(0, i).join("/");
      const key = prefix.normalize("NFC").toLowerCase();
      const prior = seen.get(key);
      const directory = i < segments.length;
      requireThat(!prior || (prior.prefix === prefix && prior.directory && directory),
        "PATH_COLLISION", file);
      seen.set(key, { prefix, directory });
    }
  }
  return paths;
}

export const modeOf = (stat, version = 2) => version >= 3 ? stat.mode & 0o777 :
  stat.mode & 0o111 ? 0o755 : 0o644;
export const snapshotHash = entries => hash("snapshot", entries);
export const artifactHash = (baseline, result) => hash("artifact", [baseline, result]);

export function walk(root) {
  const found = [];
  function visit(directory, prefix) {
    for (const name of fs.readdirSync(directory, { encoding: "buffer" })) {
      const file = relativePath(prefix + utf8(name));
      const absolute = path.join(root, file);
      const stat = fs.lstatSync(absolute);
      requireThat(stat.isFile() || stat.isDirectory(), "UNSAFE_FILE", file, 3);
      if (stat.isDirectory()) visit(absolute, file + "/");
      else found.push(file);
    }
  }
  visit(root, "");
  return inventoryPaths(found);
}

export function capture(root, inventory, { optional = [], strict = false, version = 2 } = {}) {
  const absolute = fs.realpathSync(root);
  requireThat(fs.statSync(absolute).isDirectory(), "INVALID_DIRECTORY", root);
  const files = inventoryPaths(inventory);
  if (strict) {
    const permitted = new Set(files);
    requireThat(walk(absolute).every(file => permitted.has(file)), "OUT_OF_SCOPE_FILE");
  }
  const entries = [];
  const blobs = new Map();
  for (const file of files) {
    const location = localPath(absolute, file);
    const stat = fs.lstatSync(location, { throwIfNoEntry: false });
    if (!stat) {
      requireThat(optional.includes(file), "MISSING_FILE", file, 3);
      continue;
    }
    const fd = fs.openSync(location, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const before = fs.fstatSync(fd, { bigint: true });
      const bytes = fs.readFileSync(fd);
      const after = fs.fstatSync(fd, { bigint: true });
      requireThat(before.isFile() && before.size === BigInt(bytes.length) &&
        before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs, "SNAPSHOT_DRIFT", file, 3);
      const digest = sha256(bytes);
      entries.push([file, modeOf(stat,version), bytes.length, digest]);
      blobs.set(digest, bytes);
    } finally {
      fs.closeSync(fd);
    }
  }
  return { entries, blobs, hash: snapshotHash(entries) };
}

export function materialize(root, entries, blob) {
  inventoryPaths(entries.map(([file]) => file));
  for (const [file, mode, length, digest] of entries) {
    requireThat(isNatural(mode) && mode <= 0o777 && isNatural(length) && isHash(digest), "CORRUPT_SNAPSHOT", file, 3);
    const bytes = blob(digest);
    requireThat(bytes.length === length && sha256(bytes) === digest, "CORRUPT_BLOB", file, 3);
    const target = localPath(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, bytes, { flag: "wx", mode });
    fs.chmodSync(target, mode);
  }
}

export function entriesByPath(entries) {
  return new Map(entries.map(row => [row[0], row]));
}

export function snapshotDelta(before, after) {
  const left = entriesByPath(before);
  const right = entriesByPath(after);
  return [...new Set([...left.keys(), ...right.keys()])].sort(compare)
    .map(file => ({ file, before: left.get(file) ?? null, after: right.get(file) ?? null }))
    .filter(row => canonical(row.before) !== canonical(row.after));
}

export function outsideRepo(repo, proposed) {
  const missing = [];
  let existing = path.resolve(proposed);
  while (!fs.existsSync(existing)) {
    missing.unshift(path.basename(existing));
    const parent = path.dirname(existing);
    if (parent === existing) throw new EngineError("INVALID_STATE_DIR");
    existing = parent;
  }
  const root = path.join(fs.realpathSync(existing), ...missing);
  const relative = path.relative(repo, root);
  requireThat(relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative),
    "STATE_DIR_IN_PROJECT");
  return root;
}
