#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteJson, readJsonSafe } from "./jobs.mjs";
import { commitSession } from "./sessions.mjs";
import {
  handleCodexGenerateImage,
  handleCodexReply,
  handleCodexReview,
  handleCodexRun,
} from "./requests.mjs";

const MAX_LOG_FILE_BYTES = 16 * 1024 * 1024;

async function main() {
  const jobDir = process.argv[2];
  if (!jobDir || !existsSync(jobDir)) {
    process.exit(2);
  }

  const jobFile = join(jobDir, "job.json");
  const requestFile = join(jobDir, "request.json");
  const resultFile = join(jobDir, "result.json");
  const cancelFile = join(jobDir, "cancel.json");
  const stdoutFile = join(jobDir, "stdout.log");
  const stderrFile = join(jobDir, "stderr.log");

  let meta = readJsonSafe(jobFile) || {
    job_id: "unknown",
    bridge: "codex-bridge",
    action: "run",
    status: "running",
    created_at: new Date().toISOString(),
  };

  const updateMeta = (patch) => {
    meta = {
      ...meta,
      ...patch,
      runner_pid: process.pid,
      updated_at: new Date().toISOString(),
    };
    try {
      atomicWriteJson(jobFile, meta);
    } catch {}
  };

  let request;
  try {
    request = JSON.parse(readFileSync(requestFile, "utf8"));
  } catch (err) {
    const now = new Date().toISOString();
    const errorMsg = `Failed to load job request: ${err.message}`;
    updateMeta({ status: "failed", ok: false, error: errorMsg, finished_at: now });
    atomicWriteJson(resultFile, { ok: false, job_id: meta.job_id, status: "failed", errors: [errorMsg] });
    process.exit(1);
  }

  // Delete request payload immediately after reading so prompts do not linger on disk.
  try { unlinkSync(requestFile); } catch {}

  updateMeta({ status: "running" });

  const controller = new AbortController();
  let cancelInfo = null;

  const triggerCancel = (info) => {
    cancelInfo = info || cancelInfo || { reason: "Cancelled by signal", force: false };
    if (!controller.signal.aborted) {
      controller.abort({ force: Boolean(cancelInfo.force), reason: cancelInfo.reason });
    }
  };

  const checkCancelFile = () => {
    const info = readJsonSafe(cancelFile);
    if (info) triggerCancel(info);
  };

  process.on("SIGTERM", () => {
    const info = readJsonSafe(cancelFile);
    triggerCancel(info || { reason: "Cancelled by SIGTERM", force: false });
  });
  process.on("SIGINT", () => {
    const info = readJsonSafe(cancelFile);
    triggerCancel(info || { reason: "Cancelled by SIGINT", force: false });
  });

  // Poll cancel.json for cross-platform cancellation (especially Windows where SIGTERM kills immediately).
  const cancelPoll = setInterval(checkCancelFile, 100);
  cancelPoll.unref();
  checkCancelFile();

  let stdoutBytes = 0;
  let stderrBytes = 0;
  let stdoutTruncatedNoted = false;
  let stderrTruncatedNoted = false;

  const appendLog = (filePath, chunk, isStderr) => {
    const len = Buffer.byteLength(chunk, "utf8");
    if (isStderr) {
      if (stderrBytes + len > MAX_LOG_FILE_BYTES) {
        if (!stderrTruncatedNoted) {
          stderrTruncatedNoted = true;
          try { appendFileSync(filePath, "\n...[log size limit reached]...\n", { encoding: "utf8", mode: 0o600 }); } catch {}
        }
        return;
      }
      stderrBytes += len;
    } else {
      if (stdoutBytes + len > MAX_LOG_FILE_BYTES) {
        if (!stdoutTruncatedNoted) {
          stdoutTruncatedNoted = true;
          try { appendFileSync(filePath, "\n...[log size limit reached]...\n", { encoding: "utf8", mode: 0o600 }); } catch {}
        }
        return;
      }
      stdoutBytes += len;
    }
    try {
      appendFileSync(filePath, chunk, { encoding: "utf8", mode: 0o600 });
    } catch {}
  };

  const hooks = {
    timeoutSecOverride: request.timeoutSec,
    signal: controller.signal,
    onSpawn: (child) => {
      updateMeta({ child_pid: child.pid });
    },
    onStdout: (chunk) => appendLog(stdoutFile, chunk, false),
    onStderr: (chunk) => appendLog(stderrFile, chunk, true),
  };

  try {
    let rawRes;
    const { action, input, preparedSession } = request;
    if (action === "run") {
      rawRes = await handleCodexRun(input, hooks);
      if (preparedSession) rawRes = commitSession(input, false, preparedSession, rawRes);
    } else if (action === "reply") {
      rawRes = await handleCodexReply(input, hooks);
      if (preparedSession) rawRes = commitSession(input, true, preparedSession, rawRes);
    } else if (action === "generate_image") {
      rawRes = await handleCodexGenerateImage(input, hooks);
      if (preparedSession) rawRes = commitSession(input, false, preparedSession, rawRes);
    } else if (action === "review") {
      rawRes = await handleCodexReview(input, hooks);
    } else {
      throw new Error(`INVALID_ACTION: ${action}`);
    }

    clearInterval(cancelPoll);
    checkCancelFile();

    let payload;
    try {
      payload = JSON.parse(rawRes.text);
    } catch {
      payload = { ok: !rawRes.isError, final_message: rawRes.text };
    }

    const wasCancelled = Boolean(cancelInfo || controller.signal.aborted || payload.cancelled);
    const timedOut = Boolean(payload.timed_out);
    const ok = Boolean(!wasCancelled && !timedOut && !rawRes.isError && payload.ok);
    const status = wasCancelled
      ? "cancelled"
      : timedOut
        ? "timed_out"
        : ok
          ? "completed"
          : "failed";

    const finalPayload = {
      ...payload,
      ok,
      job_id: meta.job_id,
      status,
      ...(wasCancelled ? { cancelled: true, cancel_reason: cancelInfo?.reason || "Cancelled" } : {}),
    };

    const now = new Date().toISOString();
    atomicWriteJson(resultFile, finalPayload);
    updateMeta({
      status,
      ok,
      cancelled: wasCancelled,
      cancel_requested: wasCancelled,
      cancel_reason: cancelInfo?.reason || null,
      timed_out: timedOut,
      exit_code: payload.exit_code ?? null,
      thread_id: payload.thread_id || meta.thread_id || null,
      error: ok
        ? null
        : (wasCancelled
            ? (cancelInfo?.reason || "Cancelled")
            : (Array.isArray(payload.errors) && payload.errors.length > 0 ? payload.errors[0] : (payload.error || "Job failed"))),
      finished_at: now,
    });
  } catch (err) {
    clearInterval(cancelPoll);
    checkCancelFile();
    const wasCancelled = Boolean(cancelInfo || controller.signal.aborted);
    const status = wasCancelled ? "cancelled" : "failed";
    const errMsg = err?.message || String(err);
    const now = new Date().toISOString();
    atomicWriteJson(resultFile, {
      ok: false,
      job_id: meta.job_id,
      status,
      cancelled: wasCancelled,
      ...(wasCancelled ? { cancel_reason: cancelInfo?.reason || "Cancelled" } : {}),
      errors: [wasCancelled ? (cancelInfo?.reason || errMsg) : errMsg],
    });
    updateMeta({
      status,
      ok: false,
      cancelled: wasCancelled,
      cancel_requested: wasCancelled,
      cancel_reason: cancelInfo?.reason || null,
      error: wasCancelled ? (cancelInfo?.reason || errMsg) : errMsg,
      finished_at: now,
    });
    process.exitCode = 1;
  }
}

main().catch((err) => {
  try {
    process.stderr.write(`[codex-bridge job-runner] fatal: ${err?.stack || err}\n`);
  } catch {}
  process.exit(1);
});
