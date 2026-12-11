/**
 * Antigravity (`agy`) subprocess runner and session discovery.
 * - Uses Go `--flag=value` syntax via spawn argv arrays (no shell, no leading-`-` injection).
 * - Spawns `agy` detached so `/stop` and shutdown terminate the entire process group
 *   (including surviving descendants that ignore SIGTERM after leader exit).
 * - Discovers resumable sessions primarily from `${agyHome}/conversations/*.db` mtimes,
 *   enriched with `${agyHome}/brain/<id>/.system_generated/swarm/` and `agy conversations list`.
 */

import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { CLI_TIMEOUT_MS, KILL_GRACE_MS } from "./config.mjs";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_LINE_BYTES = 2 * 1024 * 1024;
const PERMISSION_STEP_TYPES = new Set([
  "ask_permission",
  "ask_custom_permission",
  "ask_question",
]);
const SUCCESS_STATUSES = new Set(["SUCCESS", "DONE", "OK", "COMPLETED"]);
const TIMEOUT_STATUSES = new Set(["TIMEOUT", "TIMED_OUT", "DEADLINE_EXCEEDED", "PRINT_TIMEOUT"]);
const STOPPED_STATUSES = new Set(["STOPPED", "CANCELED", "CANCELLED", "INTERRUPTED"]);
const BLOCKED_STATUSES = new Set(["WAITING", "WAITING_INPUT", "BLOCKED", "PERMISSION_DENIED"]);
const TIMEOUT_ERROR_RE = /(?:print[_ ]timeout|deadline[_ ]exceeded|\btimed out\b)/i;
const TIMEOUT_STDERR_RE =
  /\[agy\]\s*print timeout\b|print timeout after\b|"reason"\s*:\s*"print_timeout"|"status"\s*:\s*"DEADLINE_EXCEEDED"/i;
const PERMISSION_DENIAL_RE =
  /(?:permission denied|requires approval|approval required|cannot prompt|non-interactive.*permission|denied by permission)/i;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function isConversationOnDisk(agyHome, conversationId) {
  if (!agyHome || !conversationId || !UUID_RE.test(conversationId)) return false;
  return existsSync(join(agyHome, "conversations", `${conversationId}.db`));
}

/**
 * Read swarm metadata (`members.json`, `plan.json`, and tail of `board.jsonl`)
 * for a conversation ID if it exists.
 */
export function readSwarmMetadata(agyHome, conversationId) {
  const swarmDir = join(agyHome, "brain", conversationId, ".system_generated", "swarm");
  if (!existsSync(swarmDir)) {
    return {
      isSwarm: false,
      swarmTitle: "",
      goalTitle: "",
      goalLine: "",
      workerCount: 0,
      activeWorkers: 0,
      activeNonCoordinatorWorkers: 0,
      lastSeq: 0,
      members: {},
      plan: null,
    };
  }

  const membersJson = readJsonSafe(join(swarmDir, "members.json"));
  const planJson = readJsonSafe(join(swarmDir, "plan.json"));
  const membersMap =
    membersJson?.members && typeof membersJson.members === "object" ? membersJson.members : {};

  let workerCount = 0;
  let activeWorkers = 0;
  let activeNonCoordinatorWorkers = 0;
  for (const [name, m] of Object.entries(membersMap)) {
    if (!m || typeof m !== "object" || m.killed) continue;
    workerCount += 1;
    const isWorking = m.wake_mode === "working" || m.phase === "RUNNING";
    if (isWorking) {
      activeWorkers += 1;
      if (m.role !== "coordinator" && name !== "coordinator") {
        activeNonCoordinatorWorkers += 1;
      }
    }
  }

  let lastSeq = 0;
  const boardPath = join(swarmDir, "board.jsonl");
  if (existsSync(boardPath)) {
    try {
      const content = readFileSync(boardPath, "utf8");
      const lines = content.split("\n");
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          if (typeof parsed?.seq === "number") {
            lastSeq = parsed.seq;
            break;
          }
        } catch {
          // keep scanning upward
        }
      }
    } catch {
      // ignore
    }
  }

  return {
    isSwarm: Boolean(membersJson || planJson || existsSync(boardPath)),
    swarmTitle: typeof membersJson?.title === "string" ? membersJson.title : "",
    goalTitle: typeof planJson?.goal?.title === "string" ? planJson.goal.title : "",
    goalLine: typeof planJson?.goal?.line === "string" ? planJson.goal.line : "",
    workerCount,
    activeWorkers,
    activeNonCoordinatorWorkers,
    lastSeq,
    members: membersMap,
    plan: planJson,
  };
}

/**
 * Read the last N valid entries from a conversation's `board.jsonl`.
 */
export function readRecentBoardEntries(agyHome, conversationId, limit = 8) {
  const boardPath = join(
    agyHome,
    "brain",
    conversationId,
    ".system_generated",
    "swarm",
    "board.jsonl"
  );
  if (!existsSync(boardPath)) return [];
  try {
    const raw = readFileSync(boardPath, "utf8");
    const entries = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && typeof parsed.seq === "number") {
          entries.push(parsed);
        }
      } catch {
        // skip corrupt line
      }
    }
    return entries.slice(-Math.max(1, limit));
  } catch {
    return [];
  }
}

/**
 * Parse `agy conversations list` tabular stdout into a map keyed by conversation ID.
 */
export function parseConversationsListOutput(stdout) {
  const byId = new Map();
  if (typeof stdout !== "string" || !stdout.trim()) return byId;

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(
      /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+([\d.]+\s*[KMGTP]?B)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)\s*(.*)$/i
    );
    if (!match) continue;
    const [, id, sizeText, modifiedText, status, rawTitle] = match;
    const title = (rawTitle || "").trim();
    byId.set(id, {
      conversationId: id,
      sizeText: sizeText.trim(),
      modifiedText: modifiedText.trim(),
      status: status.trim(),
      title: title === "(untitled)" ? "" : title,
    });
  }
  return byId;
}

function runAgyProbe(agyBin, args, { timeoutMs = CLI_TIMEOUT_MS, killGraceMs = KILL_GRACE_MS, ...options } = {}) {
  return new Promise((resolve, reject) => {
    let deadline;
    let killTimer;
    let timedOut = false;
    const child = execFile(agyBin, args, options, (err, stdout, stderr) => {
      clearTimeout(deadline);
      clearTimeout(killTimer);
      if (timedOut) reject(new Error(`agy ${args[0]} timed out after ${timeoutMs}ms`));
      else if (err) reject(err);
      else resolve({ stdout, stderr });
    });
    if (timeoutMs > 0) {
      deadline = setTimeout(() => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        timedOut = true;
        child.kill("SIGTERM");
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }, killGraceMs);
        killTimer.unref();
      }, timeoutMs);
      deadline.unref();
    }
  });
}

export async function checkAgyExecutable(agyBin, options) {
  try {
    const { stdout, stderr } = await runAgyProbe(agyBin, ["--version"], options);
    return { ok: true, version: (stdout || stderr || "").trim().split("\n")[0] || "ok" };
  } catch (err) {
    return { ok: false, error: err.message || "agy unavailable" };
  }
}

/**
 * Best-effort call to `agy conversations list --limit 0 --sort age` for title enrichment.
 */
export async function fetchAgyConversationTitles({
  agyBin = "agy",
  agyHome = "",
  env = process.env,
  timeoutMs = CLI_TIMEOUT_MS,
  killGraceMs = KILL_GRACE_MS,
} = {}) {
  try {
    const { stdout } = await runAgyProbe(agyBin, ["conversations", "list", "--limit", "0", "--sort", "age"], {
      timeoutMs, killGraceMs, maxBuffer: 2 * 1024 * 1024,
      env: agyHome ? { ...env, AGY_HOME: agyHome } : env,
    });
    return parseConversationsListOutput(stdout);
  } catch {
    return new Map();
  }
}

/**
 * Discover resumable Antigravity conversations sorted newest-first.
 * Primary source: `${agyHome}/conversations/*.db` mtimes (with `.db-wal`/`.db-shm` busy hint).
 * Secondary enrichment: swarm metadata + `agy conversations list` titles + tracked bridge sessions.
 */
export async function discoverSessions({
  agyHome,
  agyBin = "agy",
  trackedSessions = [],
  limit = 10,
  includeCliTitles = true,
  env = process.env,
} = {}) {
  const convDir = join(agyHome, "conversations");
  const diskById = new Map();

  if (existsSync(convDir)) {
    let files = [];
    try {
      files = readdirSync(convDir);
    } catch {
      files = [];
    }

    const fileSet = new Set(files);
    for (const file of files) {
      if (!file.endsWith(".db")) continue;
      const id = file.slice(0, -3);
      if (!UUID_RE.test(id)) continue;
      const dbPath = join(convDir, file);
      let mtimeMs = 0;
      let sizeBytes = 0;
      try {
        const st = statSync(dbPath);
        mtimeMs = st.mtimeMs;
        sizeBytes = st.size;
      } catch {
        continue;
      }

      const walName = `${id}.db-wal`;
      const shmName = `${id}.db-shm`;
      let walSize = 0;
      if (fileSet.has(walName)) {
        try {
          const walSt = statSync(join(convDir, walName));
          mtimeMs = Math.max(mtimeMs, walSt.mtimeMs);
          walSize = walSt.size;
        } catch {
          // ignore
        }
      }
      if (fileSet.has(shmName)) {
        try {
          const shmSt = statSync(join(convDir, shmName));
          mtimeMs = Math.max(mtimeMs, shmSt.mtimeMs);
        } catch {
          // ignore
        }
      }

      const busyOnDisk = fileSet.has(shmName) && walSize > 0;
      diskById.set(id, {
        conversationId: id,
        mtimeMs,
        sizeBytes,
        busyOnDisk,
        resumable: true,
      });
    }
  }

  const cliTitles = includeCliTitles
    ? await fetchAgyConversationTitles({ agyBin, agyHome, env })
    : new Map();

  const trackedById = new Map();
  for (const s of trackedSessions) {
    if (s?.conversationId) trackedById.set(s.conversationId, s);
  }

  const allIds = new Set([...diskById.keys(), ...trackedById.keys()]);
  const merged = [];

  for (const id of allIds) {
    const disk = diskById.get(id);
    const tracked = trackedById.get(id);
    const cli = cliTitles.get(id);
    if (!disk && !tracked) continue;

    const swarm = readSwarmMetadata(agyHome, id);
    const title =
      swarm.swarmTitle ||
      swarm.goalTitle ||
      tracked?.title ||
      cli?.title ||
      "(untitled)";
    const updatedAt = Math.max(disk?.mtimeMs || 0, tracked?.updatedAt || 0);

    merged.push({
      conversationId: id,
      shortId: id.slice(0, 8),
      title,
      cwd: tracked?.cwd || "",
      ownerScopeKey: tracked?.ownerScopeKey || tracked?.scopeKey || "",
      ownerOpenId: tracked?.ownerOpenId || "",
      ownerChatType: tracked?.ownerChatType || "",
      updatedAt,
      sizeBytes: disk?.sizeBytes || 0,
      busy: Boolean(tracked?.status === "running" || disk?.busyOnDisk),
      isSwarm: swarm.isSwarm,
      workerCount: swarm.workerCount,
      activeWorkers: swarm.activeWorkers,
      lastSeq: swarm.lastSeq,
      onDisk: Boolean(disk),
      resumable: Boolean(disk?.resumable || tracked),
      tracked: Boolean(tracked),
      status: tracked?.status || cli?.status || (disk?.busyOnDisk ? "active" : "idle"),
    });
  }

  merged.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return limit > 0 ? merged.slice(0, limit) : merged;
}

/**
 * Build argv array for `agy` using Go `--flag=value` syntax so user text
 * beginning with `-` can never be parsed as CLI flags.
 */
export function buildAgyArgs({
  prompt,
  conversationId = "",
  mode = "",
  dangerouslySkipPermissions = false,
  model = "",
  effort = "",
  printTimeout = "0s",
}) {
  const args = [
    "--output-format=stream-json",
    `--print-timeout=${printTimeout}`,
  ];
  if (conversationId) {
    args.push(`--resume=${conversationId}`);
  }
  if (mode) {
    args.push(`--mode=${mode}`);
  }
  if (dangerouslySkipPermissions) {
    args.push("--dangerously-skip-permissions");
  }
  if (model) {
    args.push(`--model=${model}`);
  }
  if (effort) {
    args.push(`--effort=${effort}`);
  }
  args.push(`--print=${prompt}`);
  return args;
}

function isProcessGroupAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function signalProcessGroup(pid, sig) {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, sig);
    return;
  } catch (err) {
    if (err?.code === "ESRCH") return;
  }
  try {
    process.kill(pid, sig);
  } catch {
    // already gone
  }
}

async function ensureProcessGroupDead(pid, graceMs) {
  if (!pid || pid <= 0) return;
  const deadline = Date.now() + Math.max(50, graceMs);
  while (Date.now() < deadline) {
    if (!isProcessGroupAlive(pid)) return;
    await sleep(50);
  }
  signalProcessGroup(pid, "SIGKILL");
  // Brief wait to let kernel reap SIGKILL'd descendants.
  for (let i = 0; i < 6; i += 1) {
    if (!isProcessGroupAlive(pid)) return;
    await sleep(30);
  }
}

/**
 * Normalize raw `agy` result status + exit code + permission denial heuristics
 * into one of: "SUCCESS" | "TIMEOUT" | "STOPPED" | "BLOCKED" | "ERROR".
 */
export function normalizeAgyOutcome({ aborted, exitCode, finalResult, stderrText, permissionDenied }) {
  if (aborted) return "STOPPED";
  const raw = String(finalResult?.status || "").trim().toUpperCase();
  const finishReason = String(finalResult?.finished_reason || "").trim().toUpperCase();

  if (
    TIMEOUT_STATUSES.has(raw) ||
    TIMEOUT_STATUSES.has(finishReason) ||
    TIMEOUT_ERROR_RE.test(String(finalResult?.error || "")) ||
    TIMEOUT_STDERR_RE.test(stderrText || "")
  ) {
    return "TIMEOUT";
  }
  if (permissionDenied || BLOCKED_STATUSES.has(raw) || BLOCKED_STATUSES.has(finishReason)) {
    return "BLOCKED";
  }
  if (STOPPED_STATUSES.has(raw) || STOPPED_STATUSES.has(finishReason)) {
    return "STOPPED";
  }
  if (raw) {
    if (SUCCESS_STATUSES.has(raw) && exitCode === 0) return "SUCCESS";
    return "ERROR";
  }
  if (exitCode === 0 && !PERMISSION_DENIAL_RE.test(stderrText || "")) {
    return "SUCCESS";
  }
  return PERMISSION_DENIAL_RE.test(stderrText || "") ? "BLOCKED" : "ERROR";
}

/**
 * Execute one `agy` turn with real-time stream-json parsing and guaranteed
 * detached process-group teardown on abort.
 */
export function runAgyTurn({
  agyBin = "agy",
  prompt,
  conversationId = "",
  cwd,
  mode = "",
  dangerouslySkipPermissions = false,
  model = "",
  effort = "",
  printTimeout = "0s",
  maxPromptBytes = 64 * 1024,
  killGraceMs = KILL_GRACE_MS,
  signal,
  env = process.env,
  onInit,
  onStepUpdate,
  onPermissionRequest,
}) {
  const promptText = String(prompt || "");
  if (!promptText.trim()) {
    return Promise.reject(new Error("Prompt must not be empty."));
  }
  if (Buffer.byteLength(promptText, "utf8") > maxPromptBytes) {
    return Promise.reject(
      new Error(`Prompt exceeds maximum allowed size (${maxPromptBytes} bytes).`)
    );
  }

  const args = buildAgyArgs({
    prompt: promptText,
    conversationId,
    mode,
    dangerouslySkipPermissions,
    model,
    effort,
    printTimeout,
  });

  return new Promise((resolvePromise, rejectPromise) => {
    let child;
    try {
      child = spawn(agyBin, args, {
        cwd,
        env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      rejectPromise(err);
      return;
    }

    const childPid = child.pid;
    let settled = false;
    let aborted = false;
    let abortStartedAt = 0;
    let killTimer = null;
    let stdoutBuf = Buffer.alloc(0);
    let stderrText = "";
    let detectedConversationId = conversationId || "";
    let permissionMode = "";
    let accumulatedResponse = "";
    let finalResult = null;
    let initFired = false;
    let permissionDenied = false;

    const terminateGroup = () => {
      if (aborted) return;
      aborted = true;
      abortStartedAt = Date.now();
      signalProcessGroup(childPid, "SIGTERM");
      killTimer = setTimeout(() => {
        signalProcessGroup(childPid, "SIGKILL");
      }, killGraceMs);
      killTimer.unref?.();
    };

    const onAbort = () => terminateGroup();
    if (signal) {
      if (signal.aborted) {
        terminateGroup();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const handleLine = (line) => {
      if (!line.trim()) return;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object") return;

      if (parsed.event === "init") {
        const cid = parsed.conversation_id || parsed.init?.conversation_id || detectedConversationId;
        if (cid) detectedConversationId = cid;
        permissionMode = parsed.init?.permission_mode || "";
        if (!initFired) {
          initFired = true;
          try {
            onInit?.({
              conversationId: detectedConversationId,
              cwd: parsed.init?.cwd || cwd,
              permissionMode,
              tools: Array.isArray(parsed.init?.tools) ? parsed.init.tools : [],
            });
          } catch {
            // callback errors must not crash stream reader
          }
        }
        return;
      }

      if (parsed.event === "step_update" && parsed.step_update) {
        const step = parsed.step_update;
        if (step.conversation_id && !detectedConversationId) {
          detectedConversationId = step.conversation_id;
        }
        if (step.step_type === "agent_response" && typeof step.text_delta === "string") {
          accumulatedResponse += step.text_delta;
        }
        const isPermissionStep =
          PERMISSION_STEP_TYPES.has(step.step_type) ||
          (step.tool_name && PERMISSION_STEP_TYPES.has(step.tool_name));
        if (
          isPermissionStep &&
          (String(step.state || "").toUpperCase() === "DENIED" ||
            PERMISSION_DENIAL_RE.test(String(step.error || step.text_delta || "")))
        ) {
          permissionDenied = true;
        }
        if (isPermissionStep) {
          try {
            onPermissionRequest?.(step);
          } catch {
            // ignore
          }
        }
        try {
          onStepUpdate?.(step, { isPermissionStep });
        } catch {
          // ignore
        }
        return;
      }

      if (parsed.event === "result" && parsed.result) {
        finalResult = parsed.result;
        if (finalResult.conversation_id) {
          detectedConversationId = finalResult.conversation_id;
        }
        if (PERMISSION_DENIAL_RE.test(String(finalResult.error || ""))) {
          permissionDenied = true;
        }
      }
    };

    child.stdout.on("data", (chunk) => {
      stdoutBuf = stdoutBuf.length ? Buffer.concat([stdoutBuf, chunk]) : chunk;
      let nlIdx = stdoutBuf.indexOf(0x0a);
      while (nlIdx !== -1) {
        const lineBuf = stdoutBuf.subarray(0, nlIdx);
        stdoutBuf = stdoutBuf.subarray(nlIdx + 1);
        if (lineBuf.length <= MAX_LINE_BYTES) {
          handleLine(lineBuf.toString("utf8"));
        }
        nlIdx = stdoutBuf.indexOf(0x0a);
      }
      if (stdoutBuf.length > MAX_LINE_BYTES) {
        stdoutBuf = Buffer.alloc(0);
      }
    });

    child.stderr.on("data", (chunk) => {
      const txt = chunk.toString("utf8");
      if (PERMISSION_DENIAL_RE.test(txt)) {
        permissionDenied = true;
      }
      if (stderrText.length < 16_384) {
        stderrText += txt;
      }
    });

    const cleanup = () => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    child.on("error", (err) => {
      cleanup();
      if (settled) return;
      settled = true;
      rejectPromise(err);
    });

    child.on("close", async (code, sig) => {
      if (stdoutBuf.length > 0 && stdoutBuf.length <= MAX_LINE_BYTES) {
        handleLine(stdoutBuf.toString("utf8"));
        stdoutBuf = Buffer.alloc(0);
      }

      // If aborted, do NOT cancel SIGKILL early while descendants remain in the process group!
      if (aborted) {
        signalProcessGroup(childPid, "SIGTERM");
        const remainingGrace = Math.max(
          50,
          killGraceMs - (abortStartedAt ? Date.now() - abortStartedAt : 0)
        );
        await ensureProcessGroupDead(childPid, remainingGrace);
      }

      cleanup();
      if (settled) return;
      settled = true;

      const response =
        (typeof finalResult?.response === "string" && finalResult.response) ||
        accumulatedResponse ||
        "";
      const resultStatus = normalizeAgyOutcome({
        aborted,
        exitCode: code,
        finalResult,
        stderrText,
        permissionDenied,
      });
      const errorMsg =
        finalResult?.error ||
        (resultStatus === "TIMEOUT"
          ? stderrText.trim() ||
            "Antigravity hit --print-timeout before the turn completed."
          : resultStatus === "BLOCKED"
            ? stderrText.trim() ||
              "Antigravity paused or denied a permission request in headless mode."
            : resultStatus === "ERROR"
              ? stderrText.trim() ||
                `agy exited with status=${finalResult?.status || "unknown"} code=${code ?? "null"} (signal ${sig ?? "none"})`
              : "");

      resolvePromise({
        conversationId: detectedConversationId,
        status: resultStatus,
        rawStatus: finalResult?.status || "",
        aborted,
        timedOut: resultStatus === "TIMEOUT",
        permissionDenied,
        exitCode: code,
        exitSignal: sig,
        response,
        error: errorMsg,
        durationSeconds:
          typeof finalResult?.duration_seconds === "number" ? finalResult.duration_seconds : 0,
        numTurns: typeof finalResult?.num_turns === "number" ? finalResult.num_turns : 0,
        usage: finalResult?.usage || null,
        permissionMode,
        stderr: stderrText.trim(),
      });
    });
  });
}
