import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { clampTimeoutSec, isPidAlive, terminatePid, truncateText } from "./process.mjs";
import { resolveProviderConfig } from "./config.mjs";
import { assertProviderReady } from "./diagnostics.mjs";
import { prepareSession } from "./sessions.mjs";
import { normalizeMode, preflightAgentAction } from "./requests.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const RUNNER_SCRIPT = join(__dirname, "job-runner.mjs");

const JOB_ID_RE = /^[a-z0-9][a-z0-9_-]{3,80}$/i;
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "timed_out"]);
const MAX_RETAINED_FINISHED_JOBS = 100;
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(sleepBuf, 0, 0, ms);
}

export function jobsRoot() {
  return join(process.env.PLUGIN_DATA || join(homedir(), ".local", "state"), "coding-bridge", "jobs");
}

export function validateJobId(jobId) {
  if (typeof jobId !== "string" || !JOB_ID_RE.test(jobId.trim())) {
    throw new Error("INVALID_JOB_ID");
  }
  const clean = jobId.trim();
  const root = resolve(jobsRoot());
  const dir = resolve(root, clean);
  if (dirname(dir) !== root) {
    throw new Error("INVALID_JOB_ID");
  }
  return { jobId: clean, dir };
}

export function atomicWriteJson(filePath, data) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  const text = JSON.stringify(data, null, 2);
  writeFileSync(tmpPath, text, { encoding: "utf8", mode: 0o600 });
  let lastErr;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      if (process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(err?.code)) {
        sleepSync(15 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  try { unlinkSync(tmpPath); } catch {}
  throw lastErr;
}

export function readJsonSafe(filePath) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      if (!existsSync(filePath)) return null;
      return JSON.parse(readFileSync(filePath, "utf8"));
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      if (attempt < 3) {
        sleepSync(10 * (attempt + 1));
        continue;
      }
      return null;
    }
  }
  return null;
}

function readRunnerPidFallback(dir, meta) {
  if (Number.isSafeInteger(meta?.runner_pid) && meta.runner_pid > 0) return meta.runner_pid;
  try {
    const raw = readFileSync(join(dir, "runner.pid"), "utf8").trim();
    const pid = Number(raw);
    if (Number.isSafeInteger(pid) && pid > 0) return pid;
  } catch {}
  return null;
}

function fileSizeSafe(filePath) {
  try {
    return statSync(filePath).size;
  } catch {
    return 0;
  }
}

function normalizeAction(raw) {
  if (raw === undefined || raw === null) return "run";
  if (typeof raw !== "string") throw new Error("INVALID_ACTION");
  const normalized = raw.trim().toLowerCase().replaceAll("-", "_");
  if (!["run", "reply", "review"].includes(normalized)) {
    throw new Error("INVALID_ACTION");
  }
  return normalized;
}

function generateJobId(provider) {
  const slug = String(provider || "coding").replace(/[^a-z0-9]/gi, "").slice(0, 12).toLowerCase() || "coding";
  const ts = Date.now().toString(36);
  const rand = randomBytes(6).toString("hex");
  return `${slug}-${ts}-${rand}`;
}

function pruneOldJobs(root) {
  try {
    if (!existsSync(root)) return;
    const finished = [];
    for (const entry of readdirSync(root)) {
      if (!JOB_ID_RE.test(entry)) continue;
      const dir = join(root, entry);
      const meta = readJsonSafe(join(dir, "job.json"));
      if (!meta || !TERMINAL_STATUSES.has(meta.status)) continue;
      const ts = Date.parse(meta.finished_at || meta.updated_at || meta.created_at || "") || 0;
      finished.push({ dir, ts });
    }
    if (finished.length <= MAX_RETAINED_FINISHED_JOBS) return;
    finished.sort((a, b) => b.ts - a.ts);
    for (const stale of finished.slice(MAX_RETAINED_FINISHED_JOBS)) {
      try {
        rmSync(stale.dir, { recursive: true, force: true });
      } catch {}
    }
  } catch {}
}

export function reconcileJob(dir) {
  let meta = readJsonSafe(join(dir, "job.json"));
  if (!meta) return null;

  const cancel = readJsonSafe(join(dir, "cancel.json"));
  const runnerPid = readRunnerPidFallback(dir, meta);
  if (runnerPid && !meta.runner_pid) {
    meta = { ...meta, runner_pid: runnerPid };
  }

  if (!TERMINAL_STATUSES.has(meta.status)) {
    const alive = runnerPid ? isPidAlive(runnerPid) : false;
    if (!alive && runnerPid) {
      const latest = readJsonSafe(join(dir, "job.json"));
      if (latest && TERMINAL_STATUSES.has(latest.status)) {
        meta = latest;
      } else {
        const now = new Date().toISOString();
        const childPid = meta.child_pid;
        if (childPid && isPidAlive(childPid)) {
          terminatePid(childPid, true);
        }
        const wasCancelled = Boolean(cancel || meta.cancel_requested);
        meta = {
          ...meta,
          status: wasCancelled ? "cancelled" : "failed",
          ok: false,
          cancelled: wasCancelled,
          cancel_requested: wasCancelled,
          cancel_reason: cancel?.reason || meta.cancel_reason || null,
          error: wasCancelled
            ? (cancel?.reason || "Job cancelled")
            : "Background job runner exited unexpectedly before recording a result.",
          finished_at: meta.finished_at || now,
          updated_at: now,
        };
        try {
          atomicWriteJson(join(dir, "job.json"), meta);
          if (!existsSync(join(dir, "result.json"))) {
            atomicWriteJson(join(dir, "result.json"), {
              ok: false,
              job_id: meta.job_id,
              provider: meta.provider,
              status: meta.status,
              cancelled: wasCancelled,
              errors: [meta.error],
            });
          }
        } catch {}
      }
    } else if (cancel) {
      meta = {
        ...meta,
        status: "cancelling",
        cancel_requested: true,
        cancel_reason: cancel.reason || meta.cancel_reason || null,
      };
    }
  }

  const startedMs = Date.parse(meta.started_at || meta.created_at || "") || 0;
  const endMs = meta.finished_at ? Date.parse(meta.finished_at) : Date.now();
  const durationMs = startedMs ? Math.max(0, endMs - startedMs) : null;

  return {
    ...meta,
    duration_ms: durationMs,
    stdout_bytes: fileSizeSafe(join(dir, "stdout.log")),
    stderr_bytes: fileSizeSafe(join(dir, "stderr.log")),
  };
}

export async function handleCodingStart(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Tool arguments must be a JSON object");
  }

  const action = normalizeAction(input.action);
  const taskInput = { ...input };
  delete taskInput.action;

  let preparedSession = null;
  let cfg;
  if (action === "run" || action === "reply") {
    const prepared = await prepareSession(taskInput, action === "reply");
    cfg = prepared.cfg;
    preparedSession = {
      id: prepared.id,
      identity: prepared.identity,
      provider: prepared.provider,
    };
  } else {
    cfg = resolveProviderConfig(taskInput.provider);
    await assertProviderReady(cfg);
  }

  preflightAgentAction(action, taskInput, cfg);

  const timeoutSec = clampTimeoutSec(taskInput.timeout_seconds);
  const root = jobsRoot();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  pruneOldJobs(root);

  const jobId = generateJobId(cfg.provider);
  const dir = join(root, jobId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const now = new Date().toISOString();
  const resolvedMode = action === "review" ? "readonly" : normalizeMode(taskInput.mode);
  const meta = {
    job_id: jobId,
    bridge: "coding-bridge",
    action,
    provider: cfg.provider,
    status: "running",
    cwd: taskInput.cwd,
    mode: resolvedMode,
    model: (typeof taskInput.model === "string" && taskInput.model.trim()) ? taskInput.model.trim() : (cfg.defaultModel || null),
    effort: taskInput.effort ?? cfg.defaultEffort ?? null,
    session_id: taskInput.session_id ?? null,
    timeout_seconds: timeoutSec,
    created_at: now,
    started_at: now,
    updated_at: now,
    finished_at: null,
    runner_pid: null,
    child_pid: null,
    cancel_requested: false,
    cancel_reason: null,
    exit_code: null,
    timed_out: false,
    cancelled: false,
    ok: null,
    error: null,
  };

  atomicWriteJson(join(dir, "request.json"), {
    action,
    input: taskInput,
    preparedSession,
    timeoutSec,
  });
  atomicWriteJson(join(dir, "job.json"), meta);
  writeFileSync(join(dir, "stdout.log"), "", { mode: 0o600 });
  writeFileSync(join(dir, "stderr.log"), "", { mode: 0o600 });

  let runner;
  try {
    runner = spawn(process.execPath, [RUNNER_SCRIPT, dir], {
      cwd: taskInput.cwd,
      env: process.env,
      detached: true,
      stdio: "ignore",
      ...(process.platform === "win32" ? { windowsHide: true } : {}),
    });
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }

  if (!runner.pid) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error("Failed to spawn background coding-bridge job runner.");
  }

  writeFileSync(join(dir, "runner.pid"), String(runner.pid), { encoding: "utf8", mode: 0o600 });
  runner.unref();

  return {
    isError: false,
    text: JSON.stringify(
      {
        ok: true,
        job_id: jobId,
        bridge: "coding-bridge",
        action,
        provider: cfg.provider,
        status: "running",
        cwd: taskInput.cwd,
        mode: resolvedMode,
        model: meta.model,
        effort: meta.effort,
        session_id: meta.session_id,
        timeout_seconds: timeoutSec,
        runner_pid: runner.pid,
        started_at: now,
        next_tools: {
          status: "coding_agent_jobs",
          log: "coding_agent_log",
          cancel: "coding_agent_cancel",
        },
      },
      null,
      2
    ),
  };
}

export async function handleCodingJobs(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Tool arguments must be a JSON object");
  }

  if (input.job_id !== undefined) {
    const { jobId, dir } = validateJobId(input.job_id);
    const job = reconcileJob(dir);
    if (!job) {
      return {
        isError: true,
        text: JSON.stringify({ ok: false, error: "JOB_NOT_FOUND", job_id: jobId }, null, 2),
      };
    }
    const includeResult = input.include_result !== false;
    const payload = { ok: true, job };
    if (includeResult && TERMINAL_STATUSES.has(job.status)) {
      const result = readJsonSafe(join(dir, "result.json"));
      if (result) payload.result = result;
    }
    return { isError: false, text: JSON.stringify(payload, null, 2) };
  }

  const filterStatus = input.status ?? "all";
  const validStatuses = new Set(["all", "running", "cancelling", "completed", "failed", "cancelled", "timed_out"]);
  if (typeof filterStatus !== "string" || !validStatuses.has(filterStatus)) {
    throw new Error("INVALID_STATUS_FILTER");
  }
  const filterProvider = typeof input.provider === "string" && input.provider.trim()
    ? input.provider.trim().toLowerCase()
    : null;
  const limitRaw = input.limit === undefined ? 50 : Number(input.limit);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 50;
  const includeResult = input.include_result === true;

  const root = jobsRoot();
  const jobs = [];
  if (existsSync(root)) {
    for (const entry of readdirSync(root)) {
      if (!JOB_ID_RE.test(entry)) continue;
      const dir = join(root, entry);
      const job = reconcileJob(dir);
      if (!job) continue;
      if (filterProvider && String(job.provider || "").toLowerCase() !== filterProvider) continue;
      if (filterStatus !== "all") {
        if (filterStatus === "running" && job.status !== "running" && job.status !== "cancelling") continue;
        if (filterStatus !== "running" && job.status !== filterStatus) continue;
      }
      if (includeResult && TERMINAL_STATUSES.has(job.status)) {
        const result = readJsonSafe(join(dir, "result.json"));
        if (result) job.result = result;
      }
      jobs.push(job);
    }
  }

  jobs.sort((a, b) => (Date.parse(b.created_at || "") || 0) - (Date.parse(a.created_at || "") || 0));
  const counts = { total: jobs.length, running: 0, completed: 0, failed: 0, cancelled: 0, timed_out: 0 };
  for (const job of jobs) {
    if (job.status === "running" || job.status === "cancelling") counts.running++;
    else if (counts[job.status] !== undefined) counts[job.status]++;
  }

  return {
    isError: false,
    text: JSON.stringify(
      {
        ok: true,
        counts,
        jobs: jobs.slice(0, limit),
      },
      null,
      2
    ),
  };
}

function readLogSlice(filePath, { offset, tailLines, maxChars }) {
  const totalBytes = fileSizeSafe(filePath);
  if (totalBytes === 0) {
    return { content: "", total_bytes: 0, offset: offset ?? 0, next_offset: 0, eof: true, truncated: false };
  }

  if (offset !== undefined) {
    const start = Math.max(0, Math.min(totalBytes, Math.floor(offset)));
    const toRead = Math.min(maxChars, totalBytes - start);
    if (toRead <= 0) {
      return { content: "", total_bytes: totalBytes, offset: start, next_offset: start, eof: start >= totalBytes, truncated: false };
    }
    const buf = Buffer.alloc(toRead);
    const fd = openSync(filePath, "r");
    let bytesRead = 0;
    try {
      bytesRead = readSync(fd, buf, 0, toRead, start);
    } finally {
      closeSync(fd);
    }
    const content = buf.subarray(0, bytesRead).toString("utf8");
    const nextOffset = start + bytesRead;
    return {
      content,
      total_bytes: totalBytes,
      offset: start,
      next_offset: nextOffset,
      eof: nextOffset >= totalBytes,
      truncated: nextOffset < totalBytes,
    };
  }

  const windowBytes = Math.min(totalBytes, Math.max(maxChars * 4, 262144));
  const start = totalBytes - windowBytes;
  const buf = Buffer.alloc(windowBytes);
  const fd = openSync(filePath, "r");
  let bytesRead = 0;
  try {
    bytesRead = readSync(fd, buf, 0, windowBytes, start);
  } finally {
    closeSync(fd);
  }
  const raw = buf.subarray(0, bytesRead).toString("utf8");
  const lines = raw.split(/\r?\n/);
  const sliced = lines.slice(-tailLines).join("\n");
  const truncated = start > 0 || lines.length > tailLines || sliced.length > maxChars;
  const content = sliced.length > maxChars ? sliced.slice(-maxChars) : sliced;
  return {
    content,
    total_bytes: totalBytes,
    offset: Math.max(0, totalBytes - Buffer.byteLength(content, "utf8")),
    next_offset: totalBytes,
    eof: true,
    truncated,
  };
}

function summarizeCodingEvents(stdoutFile, { offset, tailLines }) {
  const totalBytes = fileSizeSafe(stdoutFile);
  if (totalBytes === 0) {
    return { total_events: 0, offset: 0, next_offset: 0, events: [] };
  }
  const raw = readFileSync(stdoutFile, "utf8");
  const events = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("{")) {
      try {
        const obj = JSON.parse(line);
        events.push({
          type: obj.type || obj.subtype || "json",
          ...(obj.session_id || obj.sessionId ? { session_id: obj.session_id || obj.sessionId } : {}),
          ...(typeof obj.result === "string" ? { text: truncateText(obj.result, 1000) } : {}),
          ...(typeof obj.text === "string" ? { text: truncateText(obj.text, 1000) } : {}),
          ...(obj.is_error ? { is_error: true } : {}),
        });
        continue;
      } catch {}
    }
    events.push({ type: "line", text: truncateText(line, 500) });
  }
  const startIdx = offset !== undefined ? Math.max(0, Math.min(events.length, Math.floor(offset))) : Math.max(0, events.length - tailLines);
  const sliced = events.slice(startIdx, startIdx + tailLines);
  return {
    total_events: events.length,
    offset: startIdx,
    next_offset: startIdx + sliced.length,
    events: sliced,
  };
}

export async function handleCodingLog(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Tool arguments must be a JSON object");
  }
  const { jobId, dir } = validateJobId(input.job_id);
  const job = reconcileJob(dir);
  if (!job) {
    return {
      isError: true,
      text: JSON.stringify({ ok: false, error: "JOB_NOT_FOUND", job_id: jobId }, null, 2),
    };
  }

  const stream = input.stream ?? "combined";
  if (!["combined", "stdout", "stderr", "events"].includes(stream)) {
    throw new Error("INVALID_STREAM");
  }
  const offset = input.offset !== undefined ? Number(input.offset) : undefined;
  if (offset !== undefined && (!Number.isFinite(offset) || offset < 0)) {
    throw new Error("INVALID_OFFSET");
  }
  const tailRaw = input.tail_lines === undefined ? 100 : Number(input.tail_lines);
  const tailLines = Number.isFinite(tailRaw) ? Math.max(1, Math.min(2000, Math.floor(tailRaw))) : 100;
  const maxRaw = input.max_chars === undefined ? 16000 : Number(input.max_chars);
  const maxChars = Number.isFinite(maxRaw) ? Math.max(256, Math.min(64000, Math.floor(maxRaw))) : 16000;

  const stdoutFile = join(dir, "stdout.log");
  const stderrFile = join(dir, "stderr.log");

  if (stream === "stdout" || stream === "stderr") {
    const slice = readLogSlice(stream === "stdout" ? stdoutFile : stderrFile, { offset, tailLines, maxChars });
    return {
      isError: false,
      text: JSON.stringify(
        {
          ok: true,
          job_id: jobId,
          provider: job.provider,
          status: job.status,
          finished: TERMINAL_STATUSES.has(job.status),
          stream,
          ...slice,
        },
        null,
        2
      ),
    };
  }

  if (stream === "events") {
    const summary = summarizeCodingEvents(stdoutFile, { offset, tailLines });
    return {
      isError: false,
      text: JSON.stringify(
        {
          ok: true,
          job_id: jobId,
          provider: job.provider,
          status: job.status,
          finished: TERMINAL_STATUSES.has(job.status),
          stream: "events",
          ...summary,
        },
        null,
        2
      ),
    };
  }

  const halfChars = Math.max(256, Math.floor(maxChars / 2));
  const stdoutSlice = readLogSlice(stdoutFile, { offset: undefined, tailLines, maxChars: halfChars });
  const stderrSlice = readLogSlice(stderrFile, { offset: undefined, tailLines: Math.min(tailLines, 50), maxChars: halfChars });
  const eventsSummary = summarizeCodingEvents(stdoutFile, { offset: undefined, tailLines: Math.min(tailLines, 25) });

  return {
    isError: false,
    text: JSON.stringify(
      {
        ok: true,
        job_id: jobId,
        provider: job.provider,
        status: job.status,
        finished: TERMINAL_STATUSES.has(job.status),
        duration_ms: job.duration_ms,
        session_id: job.session_id,
        recent_events: eventsSummary.events,
        stdout_bytes: stdoutSlice.total_bytes,
        stderr_bytes: stderrSlice.total_bytes,
        stdout_tail: stdoutSlice.content,
        stderr_tail: stderrSlice.content,
      },
      null,
      2
    ),
  };
}

export async function handleCodingCancel(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Tool arguments must be a JSON object");
  }
  const { jobId, dir } = validateJobId(input.job_id);
  const job = reconcileJob(dir);
  if (!job) {
    return {
      isError: true,
      text: JSON.stringify({ ok: false, error: "JOB_NOT_FOUND", job_id: jobId }, null, 2),
    };
  }

  if (TERMINAL_STATUSES.has(job.status)) {
    return {
      isError: false,
      text: JSON.stringify(
        {
          ok: true,
          job_id: jobId,
          provider: job.provider,
          status: job.status,
          already_finished: true,
          cancelled: job.status === "cancelled",
        },
        null,
        2
      ),
    };
  }

  const force = input.force === true;
  const reason =
    typeof input.reason === "string" && input.reason.trim()
      ? input.reason.trim()
      : "Cancelled by caller";
  const now = new Date().toISOString();

  atomicWriteJson(join(dir, "cancel.json"), {
    job_id: jobId,
    cancelled_at: now,
    reason,
    force,
  });

  const runnerPid = readRunnerPidFallback(dir, job);
  const childPid = job.child_pid;

  if (process.platform === "win32") {
    if (force && childPid && isPidAlive(childPid)) {
      terminatePid(childPid, true);
    }
  } else {
    if (force && childPid && isPidAlive(childPid)) {
      terminatePid(childPid, true);
    }
    if (runnerPid && isPidAlive(runnerPid)) {
      try {
        process.kill(runnerPid, "SIGTERM");
      } catch {}
    }
  }

  const deadline = Date.now() + 300;
  let latest = reconcileJob(dir);
  while (Date.now() < deadline && latest && !TERMINAL_STATUSES.has(latest.status)) {
    sleepSync(30);
    latest = reconcileJob(dir);
  }

  if (force && latest && !TERMINAL_STATUSES.has(latest.status) && runnerPid && !isPidAlive(runnerPid)) {
    latest = reconcileJob(dir);
  }

  const finalStatus = latest?.status || "cancelling";
  return {
    isError: false,
    text: JSON.stringify(
      {
        ok: true,
        job_id: jobId,
        provider: job.provider,
        status: finalStatus,
        cancel_requested: true,
        cancel_reason: reason,
        force,
        terminated: TERMINAL_STATUSES.has(finalStatus),
      },
      null,
      2
    ),
  };
}
