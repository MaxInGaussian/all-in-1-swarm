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
import { prepareSession } from "./sessions.mjs";
import { preflightCodexAction } from "./requests.mjs";
import { parseCodexJsonl } from "./diagnostics.mjs";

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
  return join(process.env.PLUGIN_DATA || join(homedir(), ".local", "state"), "codex-bridge", "jobs");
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
  if (!["run", "reply", "review", "generate_image"].includes(normalized)) {
    throw new Error("INVALID_ACTION");
  }
  return normalized;
}

function generateJobId() {
  const ts = Date.now().toString(36);
  const rand = randomBytes(6).toString("hex");
  return `codex-${ts}-${rand}`;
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
      // Re-read once in case the runner finished right before our liveness check.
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

export async function handleCodexStart(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Tool arguments must be a JSON object");
  }
  if (input.dry_run !== undefined) {
    throw new Error("UNSUPPORTED_DRY_RUN");
  }

  const action = normalizeAction(input.action);
  const taskInput = { ...input };
  delete taskInput.action;

  if (action === "generate_image") {
    if (taskInput.sandbox !== undefined && taskInput.sandbox !== "workspace-write") {
      throw new Error("INVALID_SANDBOX");
    }
    taskInput.sandbox = "workspace-write";
  }

  let preparedSession = null;
  if (action === "run" || action === "reply" || action === "generate_image") {
    preparedSession = prepareSession(taskInput, action === "reply");
  }

  await preflightCodexAction(action, taskInput);

  const timeoutSec = clampTimeoutSec(taskInput.timeout_seconds);
  const root = jobsRoot();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  pruneOldJobs(root);

  const jobId = generateJobId();
  const dir = join(root, jobId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const now = new Date().toISOString();
  const meta = {
    job_id: jobId,
    bridge: "codex-bridge",
    action,
    status: "running",
    cwd: taskInput.cwd,
    sandbox: action === "review" ? "read-only" : (taskInput.sandbox ?? "read-only"),
    model: taskInput.model ?? null,
    reasoning_effort: taskInput.reasoning_effort ?? (action === "generate_image" ? "low" : null),
    speed: taskInput.speed ?? null,
    thread_id: taskInput.thread_id ?? null,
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
    throw new Error("Failed to spawn background Codex job runner.");
  }

  writeFileSync(join(dir, "runner.pid"), String(runner.pid), { encoding: "utf8", mode: 0o600 });
  runner.unref();

  return {
    isError: false,
    text: JSON.stringify(
      {
        ok: true,
        job_id: jobId,
        bridge: "codex-bridge",
        action,
        status: "running",
        cwd: taskInput.cwd,
        sandbox: meta.sandbox,
        model: meta.model,
        thread_id: meta.thread_id,
        timeout_seconds: timeoutSec,
        runner_pid: runner.pid,
        started_at: now,
        next_tools: {
          status: "codex_jobs",
          log: "codex_log",
          cancel: "codex_cancel",
        },
      },
      null,
      2
    ),
  };
}

export async function handleCodexJobs(input = {}) {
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

  // Tail mode: read at most last 256 KiB so huge logs stay instant.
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

function summarizeCodexEvents(stdoutFile, { offset, tailLines }) {
  const totalBytes = fileSizeSafe(stdoutFile);
  if (totalBytes === 0) {
    return { thread_id: null, commands_count: 0, files_changed_count: 0, total_events: 0, events: [], next_offset: 0 };
  }
  const raw = readFileSync(stdoutFile, "utf8");
  const parsed = parseCodexJsonl(raw);
  const events = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) continue;
    let evt;
    try { evt = JSON.parse(line); } catch { continue; }
    if (evt.type === "thread.started") {
      events.push({ type: "thread.started", thread_id: evt.thread_id || null });
    } else if (evt.type === "turn.completed") {
      events.push({ type: "turn.completed", usage: evt.usage || null });
    } else if (evt.type === "turn.failed" || evt.type === "error") {
      events.push({ type: evt.type, message: truncateText(evt.message || evt.error?.message || "", 500) });
    } else if (evt.type === "item.completed" && evt.item) {
      const item = evt.item;
      if (item.type === "agent_message" && typeof item.text === "string") {
        events.push({ type: "agent_message", text: truncateText(item.text, 1000) });
      } else if (item.type === "command_execution") {
        events.push({ type: "command_execution", command: item.command || "", exit_code: item.exit_code ?? null });
      } else if (item.type === "file_change") {
        events.push({ type: "file_change", changes: item.changes || [] });
      }
    }
  }
  const startIdx = offset !== undefined ? Math.max(0, Math.min(events.length, Math.floor(offset))) : Math.max(0, events.length - tailLines);
  const sliced = events.slice(startIdx, startIdx + tailLines);
  return {
    thread_id: parsed.threadId,
    commands_count: parsed.commands.length,
    files_changed_count: parsed.filesChanged.length,
    total_events: events.length,
    offset: startIdx,
    next_offset: startIdx + sliced.length,
    events: sliced,
  };
}

export async function handleCodexLog(input) {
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
    const summary = summarizeCodexEvents(stdoutFile, { offset, tailLines });
    return {
      isError: false,
      text: JSON.stringify(
        {
          ok: true,
          job_id: jobId,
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
  const eventsSummary = summarizeCodexEvents(stdoutFile, { offset: undefined, tailLines: Math.min(tailLines, 25) });

  return {
    isError: false,
    text: JSON.stringify(
      {
        ok: true,
        job_id: jobId,
        status: job.status,
        finished: TERMINAL_STATUSES.has(job.status),
        duration_ms: job.duration_ms,
        thread_id: job.thread_id || eventsSummary.thread_id,
        commands_count: eventsSummary.commands_count,
        files_changed_count: eventsSummary.files_changed_count,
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

export async function handleCodexCancel(input) {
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
    // On Windows, let the runner detect cancel.json and cleanly kill the child tree
    // via taskkill /T so result.json is finalized cleanly. When force=true, also
    // terminate the child tree immediately.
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

  // Wait briefly (up to 300ms) for quick runner finalization without blocking the caller turn.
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
