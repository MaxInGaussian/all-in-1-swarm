/**
 * `lark-cli` IM transport, rate limiter, and `event consume` subprocess supervisor.
 * Verified against `lark-cli 1.0.99`:
 *   - `event consume im.message.receive_v1 --as bot` (stdin kept open; stderr `[event] ready ...`)
 *   - `im +messages-send --as bot --chat-id <id> --msg-type interactive --content -`
 *   - `im +messages-reply --as bot --message-id <id> --msg-type interactive --content - [--reply-in-thread]`
 *   - `im messages patch --as bot --message-id <id> --data -`
 *   - `event status --current --json --fail-on-orphan`
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

import { CLI_TIMEOUT_MS, DEFAULT_READY_TIMEOUT_MS, KILL_GRACE_MS } from "./config.mjs";

const MAX_EVENT_LINE_BYTES = 1024 * 1024;
const MAX_INMEMORY_EVENT_QUEUE = 256;
const MAX_CONCURRENT_HANDLERS = 16;
const PERMANENT_ERROR_TYPES = new Set(["auth", "validation", "permission"]);
const PERMANENT_EXIT_CODES = new Set([2, 3]);

function sleep(ms, { unref = true, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      reject(err);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error("Aborted");
      err.name = "AbortError";
      reject(err);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (unref) timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseJsonLoose(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const first = trimmed.indexOf("{");
    const last = trimmed.lastIndexOf("}");
    if (first >= 0 && last > first) {
      try {
        return JSON.parse(trimmed.slice(first, last + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function extractLarkMessageId(parsed) {
  return (
    parsed?.data?.message_id ||
    parsed?.message_id ||
    parsed?.data?.data?.message_id ||
    ""
  );
}

export function isRateLimitOrTransientError(err) {
  if (err?.code === "LARK_CLI_TIMEOUT") return false;
  const msg = String(err?.message || "").toLowerCase();
  const subtype = String(err?.larkError?.subtype || "").toLowerCase();
  const type = String(err?.larkError?.type || "").toLowerCase();
  if (type === "network" || subtype.includes("rate_limit") || subtype.includes("timeout")) {
    return true;
  }
  return (
    msg.includes("429") ||
    msg.includes("rate limit") ||
    msg.includes("too many requests") ||
    msg.includes("timed out") ||
    msg.includes("timeout") ||
    msg.includes("etimedout") ||
    msg.includes("econnreset") ||
    msg.includes("temporarily unavailable")
  );
}

/**
 * Narrow check for Feishu errors indicating threaded replies are not supported in a chat.
 */
export function isThreadUnsupportedError(err) {
  const msg = String(err?.message || "").toLowerCase();
  return (
    msg.includes("230072") ||
    msg.includes("230073") ||
    msg.includes("reply_in_thread") ||
    msg.includes("thread is not supported") ||
    msg.includes("not support thread") ||
    msg.includes("unsupported in this chat")
  );
}

/**
 * Abortable FIFO token-bucket rate limiter (default 2.5 req/s, burst 5).
 * An aborted `signal` immediately removes its waiter and rejects with `AbortError`,
 * even if other callers are queued ahead of it.
 */
export class TokenBucket {
  constructor({ ratePerSec = 2.5, burst = 5, now = () => Date.now() } = {}) {
    this.ratePerSec = ratePerSec;
    this.burst = burst;
    this.tokens = burst;
    this.now = now;
    this.lastRefill = now();
    this.waiters = [];
    this.timer = null;
  }

  #refill() {
    const t = this.now();
    const elapsedSec = Math.max(0, (t - this.lastRefill) / 1000);
    this.tokens = Math.min(this.burst, this.tokens + elapsedSec * this.ratePerSec);
    this.lastRefill = t;
  }

  #pump() {
    this.#refill();
    while (this.waiters.length > 0 && this.tokens >= 1) {
      this.tokens -= 1;
      const waiter = this.waiters.shift();
      waiter.cleanup();
      waiter.resolve();
    }
    if (this.waiters.length === 0) {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      return;
    }
    if (!this.timer) {
      const waitMs = Math.max(20, Math.ceil(((1 - this.tokens) / this.ratePerSec) * 1000));
      this.timer = setTimeout(() => {
        this.timer = null;
        this.#pump();
      }, waitMs);
    }
  }

  acquire({ signal = null } = {}) {
    if (signal?.aborted) {
      const err = new Error("Rate limiter acquire aborted");
      err.name = "AbortError";
      return Promise.reject(err);
    }
    this.#refill();
    if (this.waiters.length === 0 && this.tokens >= 1) {
      this.tokens -= 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, cleanup: () => {} };
      const onAbort = () => {
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) this.waiters.splice(idx, 1);
        if (this.waiters.length === 0 && this.timer) {
          clearTimeout(this.timer);
          this.timer = null;
        }
        const err = new Error("Rate limiter acquire aborted");
        err.name = "AbortError";
        reject(err);
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener("abort", onAbort);
      }
      this.waiters.push(waiter);
      this.#pump();
    });
  }
}

export function makeIdempotencyKey(prefix = "swm") {
  const cleanPrefix = String(prefix || "swm").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12);
  const key = `${cleanPrefix}_${Date.now().toString(36)}_${randomBytes(6).toString("hex")}`;
  return key.slice(0, 50);
}

function runLarkCli(
  larkBin,
  args,
  { stdinData = null, timeoutMs = CLI_TIMEOUT_MS, killGraceMs = KILL_GRACE_MS, signal = null, env = process.env } = {}
) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      const err = new Error("lark-cli call aborted");
      err.name = "AbortError";
      rejectPromise(err);
      return;
    }
    let child;
    try {
      child = spawn(larkBin, args, {
        env,
        stdio: [stdinData !== null ? "pipe" : "ignore", "pipe", "pipe"],
      });
    } catch (err) {
      rejectPromise(err);
      return;
    }

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let killTimer = null;

    const killChild = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
          }
        }, killGraceMs);
        killTimer.unref?.();
      }
    };

    const onAbort = () => {
      aborted = true;
      killChild();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    timer.unref?.();

    const clearTimers = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };

    child.stdout.on("data", (chunk) => {
      if (stdout.length < 2 * 1024 * 1024) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 512 * 1024) stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      clearTimers();
      rejectPromise(err);
    });

    child.on("close", (code, sig) => {
      clearTimers();
      if (aborted) {
        const err = new Error("lark-cli call aborted");
        err.name = "AbortError";
        rejectPromise(err);
        return;
      }
      if (timedOut) {
        const err = new Error(`lark-cli timed out after ${timeoutMs}ms`);
        err.code = "LARK_CLI_TIMEOUT";
        rejectPromise(err);
        return;
      }
      const parsedOut = parseJsonLoose(stdout);
      const parsedErr = parseJsonLoose(stderr);

      if (code === 0 && parsedOut?.ok !== false) {
        resolvePromise({ stdout, stderr, json: parsedOut, exitCode: code });
        return;
      }

      const larkError = parsedOut?.error || parsedErr?.error || null;
      const errMsg =
        larkError?.message ||
        stderr.trim() ||
        stdout.trim() ||
        `lark-cli exited with code ${code ?? "null"} (signal ${sig ?? "none"})`;
      const error = new Error(errMsg);
      error.exitCode = code;
      error.larkError = larkError;
      error.stdout = stdout;
      error.stderr = stderr;
      rejectPromise(error);
    });

    if (stdinData !== null && child.stdin) {
      child.stdin.on("error", () => {
        // EPIPE handled via child close
      });
      child.stdin.end(stdinData, "utf8");
    }
  });
}

export class LarkClient {
  constructor({
    larkBin = "lark-cli",
    env = process.env,
    ratePerSec = 2.5,
    burst = 5,
    maxRetries = 3,
    retryBaseMs = 400,
    timeoutMs = CLI_TIMEOUT_MS,
    killGraceMs = KILL_GRACE_MS,
  } = {}) {
    this.larkBin = larkBin;
    this.env = env;
    this.bucket = new TokenBucket({ ratePerSec, burst });
    this.maxRetries = maxRetries;
    this.retryBaseMs = retryBaseMs;
    this.timeoutMs = timeoutMs;
    this.killGraceMs = killGraceMs;
  }

  async #execWithRetry(args, { stdinData = null, useBucket = true, signal = null } = {}) {
    let lastErr;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      if (signal?.aborted) {
        const err = new Error("lark-cli call aborted");
        err.name = "AbortError";
        throw err;
      }
      if (useBucket) await this.bucket.acquire({ signal });
      if (signal?.aborted) {
        const err = new Error("lark-cli call aborted");
        err.name = "AbortError";
        throw err;
      }
      try {
        return await runLarkCli(this.larkBin, args, {
          stdinData,
          timeoutMs: this.timeoutMs,
          killGraceMs: this.killGraceMs,
          signal,
          env: this.env,
        });
      } catch (err) {
        lastErr = err;
        if (
          signal?.aborted ||
          err?.name === "AbortError" ||
          attempt >= this.maxRetries ||
          !isRateLimitOrTransientError(err)
        ) {
          throw err;
        }
        const cap = Math.min(8000, this.retryBaseMs * 2 ** attempt);
        const delay = Math.floor(Math.random() * cap) + 100;
        await sleep(delay, { unref: false, signal });
      }
    }
    throw lastErr;
  }

  async sendCard({ chatId, card, idempotencyKey = makeIdempotencyKey("send"), signal = null }) {
    const args = [
      "im",
      "+messages-send",
      "--as",
      "bot",
      "--chat-id",
      chatId,
      "--msg-type",
      "interactive",
      "--content",
      "-",
      "--idempotency-key",
      idempotencyKey.slice(0, 50),
    ];
    const res = await this.#execWithRetry(args, { stdinData: JSON.stringify(card), signal });
    return {
      messageId: extractLarkMessageId(res.json),
      raw: res.json,
    };
  }

  async replyCard({
    messageId,
    card,
    replyInThread = false,
    idempotencyKey = makeIdempotencyKey("rply"),
    signal = null,
  }) {
    const args = [
      "im",
      "+messages-reply",
      "--as",
      "bot",
      "--message-id",
      messageId,
      "--msg-type",
      "interactive",
      "--content",
      "-",
      "--idempotency-key",
      idempotencyKey.slice(0, 50),
    ];
    if (replyInThread) {
      args.push("--reply-in-thread");
    }
    const res = await this.#execWithRetry(args, { stdinData: JSON.stringify(card), signal });
    return {
      messageId: extractLarkMessageId(res.json),
      raw: res.json,
    };
  }

  async sendMarkdown({
    chatId,
    markdown,
    replyToMessageId = "",
    replyInThread = false,
    idempotencyKey = makeIdempotencyKey("md"),
    signal = null,
  }) {
    // Send verbatim `post` JSON with a single `md` node so `lark-cli --markdown` heading
    // rewriting cannot unexpectedly expand the payload past Feishu's 30 KB limit.
    const postPayload = JSON.stringify({
      zh_cn: {
        content: [[{ tag: "md", text: String(markdown || "") }]],
      },
    });
    const args = replyToMessageId
      ? [
          "im",
          "+messages-reply",
          "--as",
          "bot",
          "--message-id",
          replyToMessageId,
          "--msg-type",
          "post",
          "--content",
          "-",
          "--idempotency-key",
          idempotencyKey.slice(0, 50),
          ...(replyInThread ? ["--reply-in-thread"] : []),
        ]
      : [
          "im",
          "+messages-send",
          "--as",
          "bot",
          "--chat-id",
          chatId,
          "--msg-type",
          "post",
          "--content",
          "-",
          "--idempotency-key",
          idempotencyKey.slice(0, 50),
        ];
    const res = await this.#execWithRetry(args, { stdinData: postPayload, signal });
    return {
      messageId: extractLarkMessageId(res.json),
      raw: res.json,
    };
  }

  async patchCard({ messageId, card, signal = null }) {
    const args = [
      "im",
      "messages",
      "patch",
      "--as",
      "bot",
      "--message-id",
      messageId,
      "--data",
      "-",
    ];
    const body = JSON.stringify({ content: JSON.stringify(card) });
    const res = await this.#execWithRetry(args, { stdinData: body, signal });
    return { ok: true, raw: res.json };
  }

  async doctor() {
    const res = await runLarkCli(this.larkBin, ["doctor"], {
      timeoutMs: this.timeoutMs,
      killGraceMs: this.killGraceMs,
      env: this.env,
    });
    return res.json;
  }

  async dryRunSendCard() {
    const probeCard = {
      schema: "2.0",
      header: { title: { tag: "plain_text", content: "Doctor Probe" }, template: "blue" },
      body: { elements: [{ tag: "markdown", content: "probe" }] },
    };
    const res = await runLarkCli(
      this.larkBin,
      [
        "im",
        "+messages-send",
        "--as",
        "bot",
        "--chat-id",
        "oc_doctor_probe",
        "--msg-type",
        "interactive",
        "--content",
        "-",
        "--dry-run",
      ],
      { stdinData: JSON.stringify(probeCard), timeoutMs: this.timeoutMs, killGraceMs: this.killGraceMs, env: this.env }
    );
    return res.json;
  }

  async eventDryRun(eventKey = "im.message.receive_v1") {
    const res = await runLarkCli(
      this.larkBin,
      ["event", "consume", eventKey, "--as", "bot", "--dry-run"],
      { timeoutMs: this.timeoutMs, killGraceMs: this.killGraceMs, env: this.env }
    );
    return res.json;
  }

  async eventStatus() {
    const res = await runLarkCli(
      this.larkBin,
      ["event", "status", "--current", "--json", "--fail-on-orphan"],
      { timeoutMs: this.timeoutMs, killGraceMs: this.killGraceMs, env: this.env }
    );
    return res.json;
  }
}

/**
 * Supervises `lark-cli event consume im.message.receive_v1 --as bot`.
 * - Keeps stdin open until intentional shutdown (prevents unbounded consume EOF exit).
 * - Waits for stderr `[event] ready event_key=...` within `readyTimeoutMs`.
 * - Dispatches parsed NDJSON events concurrently (bounded) so `/stop` never head-of-line blocks
 *   behind slow Feishu I/O in another chat/turn, while `stop()` drains all in-flight handlers.
 * - Uses referenced (non-unref) cancelable backoff timers so the process stays alive while reconnecting.
 * - Surfaces permanent auth/validation failures by calling `onFatal` and rejecting `start()`.
 */
export class EventConsumerSupervisor {
  constructor({
    larkBin = "lark-cli",
    eventKey = "im.message.receive_v1",
    env = process.env,
    readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS,
    watchdogIntervalMs = 60_000,
    killGraceMs = KILL_GRACE_MS,
    minBackoffMs = 1_000,
    maxBackoffMs = 30_000,
    maxConcurrentHandlers = MAX_CONCURRENT_HANDLERS,
    isPriorityEvent = () => false,
    larkClient = null,
    onEvent = async () => {},
    onReady = () => {},
    onReconnect = () => {},
    onDropped = () => {},
    onFatal = () => {},
    onLog = () => {},
  }) {
    this.larkBin = larkBin;
    this.eventKey = eventKey;
    this.env = env;
    this.readyTimeoutMs = readyTimeoutMs;
    this.watchdogIntervalMs = watchdogIntervalMs;
    this.killGraceMs = killGraceMs;
    this.minBackoffMs = minBackoffMs;
    this.maxBackoffMs = maxBackoffMs;
    this.maxConcurrentHandlers = maxConcurrentHandlers;
    this.isPriorityEvent = isPriorityEvent;
    this.larkClient = larkClient || new LarkClient({ larkBin, env });
    this.onEvent = onEvent;
    this.onReady = onReady;
    this.onReconnect = onReconnect;
    this.onDropped = onDropped;
    this.onFatal = onFatal;
    this.onLog = onLog;

    this.stopping = false;
    this.child = null;
    this.loopPromise = null;
    this.watchdogTimer = null;
    this.reconnectTimer = null;
    this.cancelReconnect = null;
    this.queue = [];
    this.activeHandlers = new Set();
    this.nextIngestSeq = 0;
    this.hasConnectedOnce = false;
    this.reconnectCount = 0;
    this.lastDroppedCount = 0;
  }

  start() {
    if (this.loopPromise) return this.loopPromise;
    this.stopping = false;
    this.#startWatchdog();
    this.loopPromise = this.#superviseLoop();
    return this.loopPromise;
  }

  async stop() {
    this.stopping = true;
    this.#stopWatchdog();
    if (this.cancelReconnect) {
      this.cancelReconnect();
    }
    if (this.child) {
      await this.#gracefulStopChild(this.child);
    }
    if (this.loopPromise) {
      try {
        await this.loopPromise;
      } catch {
        // Fatal errors are already handled by caller of start()
      }
    }
    // Clear unstarted queued items and wait for all active in-flight event handlers to finish.
    this.queue.length = 0;
    if (this.activeHandlers.size > 0) {
      await Promise.allSettled([...this.activeHandlers]);
    }
  }

  #startWatchdog() {
    if (!this.watchdogIntervalMs) return;
    let checking = false;
    this.watchdogTimer = setInterval(async () => {
      if (this.stopping || checking) return;
      checking = true;
      try {
        const status = await this.larkClient.eventStatus();
        const apps = Array.isArray(status?.apps) ? status.apps : [];
        let totalDropped = 0;
        for (const app of apps) {
          for (const c of app?.consumers || []) {
            if (c?.event_key === this.eventKey && typeof c?.dropped === "number") {
              totalDropped += c.dropped;
            }
          }
        }
        if (totalDropped > this.lastDroppedCount) {
          const delta = totalDropped - this.lastDroppedCount;
          this.lastDroppedCount = totalDropped;
          this.onDropped({ delta, totalDropped });
        }
      } catch (err) {
        this.onLog("warn", `Event bus watchdog check failed: ${err.message}`);
      } finally {
        checking = false;
      }
    }, this.watchdogIntervalMs);
    this.watchdogTimer.unref?.();
  }

  #stopWatchdog() {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  /**
   * Remove matching unstarted events from the pending queue (e.g. when priority `/stop`
   * supersedes an earlier `/new` waiting for a concurrency slot) and return the count removed.
   */
  cancelQueued(predicate) {
    if (typeof predicate !== "function" || this.queue.length === 0) return 0;
    let removed = 0;
    const kept = [];
    for (const item of this.queue) {
      let match = false;
      try {
        match = Boolean(predicate(item.evt, item.ingestSeq));
      } catch {
        match = false;
      }
      if (match) {
        removed += 1;
      } else {
        kept.push(item);
      }
    }
    this.queue = kept;
    return removed;
  }

  getLatestIngestSeq() {
    return this.nextIngestSeq;
  }

  #dispatchHandler(item) {
    const promise = Promise.resolve()
      .then(() =>
        this.onEvent(item.evt, {
          ingestSeq: item.ingestSeq,
          ingressAt: item.ingressAt,
        })
      )
      .catch((err) => {
        this.onLog("error", `Event handler error: ${err?.message || err}`);
      })
      .finally(() => {
        this.activeHandlers.delete(promise);
        if (!this.stopping && this.queue.length > 0) {
          this.#pumpQueue();
        }
      });
    this.activeHandlers.add(promise);
  }

  #enqueueEvent(evt) {
    if (this.stopping) return;
    this.nextIngestSeq += 1;
    const item = { evt, ingestSeq: this.nextIngestSeq, ingressAt: Date.now() };

    let priority = false;
    try {
      priority = Boolean(this.isPriorityEvent(evt));
    } catch {
      priority = false;
    }
    if (priority) {
      this.#dispatchHandler(item);
      return;
    }
    if (this.queue.length >= MAX_INMEMORY_EVENT_QUEUE) {
      this.onLog("warn", "In-memory event queue full; dropping oldest queued event.");
      this.queue.shift();
    }
    this.queue.push(item);
    this.#pumpQueue();
  }

  #pumpQueue() {
    while (!this.stopping && this.queue.length > 0 && this.activeHandlers.size < this.maxConcurrentHandlers) {
      const next = this.queue.shift();
      this.#dispatchHandler(next);
    }
  }

  #sleepBackoff(ms) {
    return new Promise((resolve) => {
      if (this.stopping) {
        resolve();
        return;
      }
      const finish = () => {
        this.reconnectTimer = null;
        this.cancelReconnect = null;
        resolve();
      };
      this.cancelReconnect = () => {
        if (this.reconnectTimer) {
          clearTimeout(this.reconnectTimer);
        }
        finish();
      };
      // Intentionally NOT unref'd so Node stays alive while waiting to reconnect!
      this.reconnectTimer = setTimeout(finish, ms);
    });
  }

  async #gracefulStopChild(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise((resolvePromise) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(sigtermTimer);
        clearTimeout(sigkillTimer);
        resolvePromise();
      };

      child.once("close", finish);

      try {
        child.stdin?.end();
      } catch {
        // ignore
      }

      const sigtermTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGTERM");
          } catch {
            // ignore
          }
        }
      }, Math.min(5_000, this.killGraceMs / 2));
      sigtermTimer.unref?.();

      const sigkillTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }, this.killGraceMs);
      sigkillTimer.unref?.();
    });
  }

  async #superviseLoop() {
    let attempt = 0;
    while (!this.stopping) {
      const outcome = await this.#runOneSession();
      if (this.stopping) break;

      if (outcome.readySeen) {
        attempt = 0;
      }

      if (outcome.fatal) {
        const fatalErr = outcome.error || new Error(outcome.reason || "Fatal lark-cli consumer error");
        this.onFatal(fatalErr);
        throw fatalErr;
      }

      attempt += 1;
      const cap = Math.min(this.maxBackoffMs, this.minBackoffMs * 2 ** Math.min(attempt - 1, 6));
      const delayMs = Math.max(250, Math.floor(Math.random() * cap));
      this.onLog(
        "warn",
        `Event consumer exited (${outcome.reason}); reconnecting in ${delayMs}ms (attempt ${attempt}).`
      );
      await this.#sleepBackoff(delayMs);
    }
  }

  #runOneSession() {
    return new Promise((resolvePromise) => {
      const args = ["event", "consume", this.eventKey, "--as", "bot"];
      let child;
      try {
        child = spawn(this.larkBin, args, {
          env: this.env,
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch (err) {
        resolvePromise({ fatal: true, readySeen: false, error: err, reason: err.message });
        return;
      }

      this.child = child;
      let settled = false;
      let readySeen = false;
      let stdoutBuf = Buffer.alloc(0);
      let stderrBuf = "";
      let structuredError = null;

      child.stdin.on("error", () => {});

      const readyMarker = `[event] ready event_key=${this.eventKey}`;
      const readyTimer = setTimeout(() => {
        if (!readySeen && !this.stopping) {
          this.onLog("warn", `Event consumer did not emit ready marker within ${this.readyTimeoutMs}ms.`);
          this.#gracefulStopChild(child);
        }
      }, this.readyTimeoutMs);
      readyTimer.unref?.();

      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        if (this.child === child) this.child = null;
        resolvePromise(outcome);
      };

      child.stdout.on("data", (chunk) => {
        stdoutBuf = stdoutBuf.length ? Buffer.concat([stdoutBuf, chunk]) : chunk;
        let nlIdx = stdoutBuf.indexOf(0x0a);
        while (nlIdx !== -1) {
          const lineBuf = stdoutBuf.subarray(0, nlIdx);
          stdoutBuf = stdoutBuf.subarray(nlIdx + 1);
          if (lineBuf.length > 0 && lineBuf.length <= MAX_EVENT_LINE_BYTES) {
            const text = lineBuf.toString("utf8").trim();
            if (text) {
              try {
                const evt = JSON.parse(text);
                if (evt && typeof evt === "object") {
                  this.#enqueueEvent(evt);
                }
              } catch {
                this.onLog("warn", "Skipped malformed JSON line from event consume stdout.");
              }
            }
          }
          nlIdx = stdoutBuf.indexOf(0x0a);
        }
        if (stdoutBuf.length > MAX_EVENT_LINE_BYTES) {
          this.onLog("warn", "Dropped oversized event line (>1MB) from event consume stdout.");
          stdoutBuf = Buffer.alloc(0);
        }
      });

      child.stderr.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        stderrBuf += text;
        if (stderrBuf.length > 32_768) {
          stderrBuf = stderrBuf.slice(-16_384);
        }
        if (!readySeen && stderrBuf.includes(readyMarker)) {
          readySeen = true;
          clearTimeout(readyTimer);
          if (this.hasConnectedOnce) {
            this.reconnectCount += 1;
            this.onReconnect({ reconnectCount: this.reconnectCount });
          } else {
            this.hasConnectedOnce = true;
          }
          this.onReady({ eventKey: this.eventKey, reconnectCount: this.reconnectCount });
        }

        const maybeJson = parseJsonLoose(text);
        if (maybeJson && maybeJson.ok === false && maybeJson.error) {
          structuredError = maybeJson.error;
        }
      });

      child.on("error", (err) => {
        const fatalSpawn =
          err?.code === "ENOENT" || err?.code === "EACCES" || err?.code === "ENOTDIR";
        finish({ fatal: fatalSpawn, readySeen, error: err, reason: err.message });
      });

      child.on("close", (code, sig) => {
        if (!structuredError) {
          const parsed = parseJsonLoose(stderrBuf);
          if (parsed && parsed.ok === false && parsed.error) {
            structuredError = parsed.error;
          }
        }
        const errType = String(structuredError?.type || "").toLowerCase();
        const isPermanent =
          !this.stopping &&
          (PERMANENT_EXIT_CODES.has(code) || PERMANENT_ERROR_TYPES.has(errType));
        const reason = structuredError
          ? `${structuredError.type || "error"}/${structuredError.subtype || ""}: ${structuredError.message || ""}${structuredError.hint ? ` (${structuredError.hint})` : ""}`
          : `exit code ${code ?? "null"} (signal ${sig ?? "none"})`;
        const error = isPermanent ? new Error(reason) : null;
        if (error && structuredError) error.larkError = structuredError;
        finish({ fatal: isPermanent, readySeen, error, reason });
      });
    });
  }
}
