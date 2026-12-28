import { evolutionDetail, groupSnapshot } from "./cards.mjs";
/**
 * Core Feishu IM Bridge orchestrator for `all-in-1-swarm`.
 * Ties together:
 *   - Fail-closed authorization (open_id, optional chat_id, group @bot mention with bot open_id)
 *   - Atomic `message_id` dedup before side effects
 *   - Per-scope + per-conversation serialization, `runId` fencing, depth-1 follow-up queue
 *   - Cross-scope `/resume` privacy isolation & pre-spawn `realpath` workspace revalidation
 *   - Real-time Swarm `board.jsonl` / `members.json` / `plan.json` watching (including post-turn continuation)
 *   - Coalesced in-place Dashboard Card patching + threaded Worker Board Cards + Final Card
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { basename } from "node:path";

import { TurnActivityTracker } from "./activity.mjs";
import {
  discoverSessions,
  isConversationOnDisk,
  readRecentBoardEntries,
  readSwarmMetadata,
  runAgyTurn,
} from "./agy.mjs";
import {
  buildBoardSummaryCard,
  buildDashboardCard,
  buildEvolveAlertCard,
  buildEvolveRoundCard,
  buildEvolveRunPickerCard,
  buildEvolveStartCard,
  buildEvolveSummaryCardWithMeta,
  buildFinalCardWithMeta,
  buildHelpCard,
  buildNoticeCard,
  buildSessionPickerCardWithMeta,
  buildWorkerEntryCard,
  measureFeishuPostEnvelopeBytes,
  shouldEmitWorkerCard,
  summarizeDisplayTitle,
  truncateForFeishuPost,
} from "./cards.mjs";
import {
  buildFreshSessionPrompt,
  buildScopeKey,
  hasStructuredBotMention,
  parseCommand,
  stripMentions,
} from "./commands.mjs";
import { resolveAllowedWorkspace, revalidateWorkspaceForSpawn } from "./config.mjs";
import {
  discoverEvolveRuns,
  EvolveWatcher,
  PAUSED_OR_TERMINAL_EVOLVE_PHASES,
  readEvolveRunPublic as discoverRun,
  TERMINAL_EVOLVE_PHASES,
} from "./evolve-watcher.mjs";
import {
  EventConsumerSupervisor,
  isThreadUnsupportedError,
  LarkClient,
  makeIdempotencyKey,
} from "./lark.mjs";
import { InstanceLock, StateStore } from "./state.mjs";
import { SwarmWatcher } from "./swarm-watcher.mjs";

const MAX_PATCH_AGE_MS = 13 * 24 * 60 * 60 * 1000;
const OVERFLOW_POST_MAX_BYTES = 24_000;
const MIN_PREFIX_LENGTH = 6;

function sha256(str) {
  return createHash("sha256").update(str).digest("hex");
}

/**
 * Leading + trailing coalesced card patcher with max 1 in-flight patch,
 * content-hash dedup, 13-day age check, and one-shot fallback rotation.
 */
class DashboardCardController {
  constructor({
    larkClient,
    signal,
    chatId,
    intervalMs = 1600,
    onRotateCard = () => {},
    onLog = () => {},
  }) {
    this.larkClient = larkClient;
    this.signal = signal;
    this.chatId = chatId;
    this.intervalMs = intervalMs;
    this.onRotateCard = onRotateCard;
    this.onLog = onLog;

    this.messageId = "";
    this.createdAt = 0;
    this.lastPatchAt = 0;
    this.lastPatchHash = "";
    this.inFlight = false;
    this.pendingCard = null;
    this.timer = null;
    this.rotatedFallback = false;
    this.closed = false;
  }

  async open(initialCard, { idempotencyKey } = {}) {
    const res = await this.larkClient.sendCard({
      chatId: this.chatId,
      card: initialCard,
      signal: this.signal,
      idempotencyKey: idempotencyKey || makeIdempotencyKey("dash"),
    });
    this.messageId = res.messageId || "";
    this.createdAt = Date.now();
    this.lastPatchAt = Date.now();
    this.lastPatchHash = sha256(JSON.stringify(initialCard));
    return this.messageId;
  }

  schedulePatch(card) {
    if (this.closed || !this.messageId) return;
    const hash = sha256(JSON.stringify(card));
    if (hash === this.lastPatchHash) {
      // Latest desired state already matches what is live on Feishu; cancel any obsolete pending patch.
      this.pendingCard = null;
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      return;
    }
    this.pendingCard = { card, hash };
    this.#pump();
  }

  async flush(finalCard, signal) {
    this.closed = true;
    if (finalCard && this.messageId) {
      const hash = sha256(JSON.stringify(finalCard));
      this.pendingCard = { card: finalCard, hash };
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    while (this.inFlight) {
      await new Promise((r) => setTimeout(r, 30));
    }
    if (this.pendingCard && this.messageId) {
      await this.#executePatch(this.pendingCard, signal);
      this.pendingCard = null;
    }
  }

  #pump() {
    if (this.closed || this.inFlight || !this.pendingCard) return;
    const elapsed = Date.now() - this.lastPatchAt;
    if (elapsed >= this.intervalMs) {
      const next = this.pendingCard;
      this.pendingCard = null;
      this.#executePatch(next).finally(() => {
        if (this.pendingCard && !this.closed) {
          this.#pump();
        }
      });
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.#pump();
      }, this.intervalMs - elapsed);
      this.timer.unref?.();
    }
  }

  async #executePatch({ card, hash }, signal = this.signal) {
    if (signal.aborted || !this.messageId || hash === this.lastPatchHash) return;
    this.inFlight = true;
    try {
      const tooOld = this.createdAt > 0 && Date.now() - this.createdAt > MAX_PATCH_AGE_MS;
      if (tooOld && !this.rotatedFallback) {
        await this.#rotate(card, hash, signal);
        return;
      }
      await this.larkClient.patchCard({ messageId: this.messageId, card, signal });
      this.lastPatchAt = Date.now();
      this.lastPatchHash = hash;
    } catch (err) {
      if (signal.aborted) return;
      this.onLog("warn", `Dashboard card patch failed: ${err.message}`);
      if (!this.rotatedFallback) {
        await this.#rotate(card, hash, signal);
      }
    } finally {
      this.inFlight = false;
    }
  }

  async #rotate(card, hash, signal) {
    this.rotatedFallback = true;
    try {
      const res = await this.larkClient.sendCard({
        chatId: this.chatId,
        card,
        signal,
        idempotencyKey: makeIdempotencyKey("rot"),
      });
      if (res.messageId) {
        this.messageId = res.messageId;
        this.createdAt = Date.now();
        this.lastPatchAt = Date.now();
        this.lastPatchHash = hash;
        this.onRotateCard(this.messageId, this.createdAt);
      }
    } catch (err) {
      this.onLog("error", `Fallback dashboard card send failed: ${err.message}`);
    }
  }
}

// Watchers and apply rechecks must never change identities.
const readEvolveRunPublic=(dir,repo,id)=>discoverRun(dir,repo,id,{exact:true});

export class FeishuBridge {
  constructor(
    config,
    {
      larkClient = null,
      stateStore = null,
      instanceLock = null,
      runAgyTurnImpl = runAgyTurn,
      discoverSessionsImpl = discoverSessions,
      createSupervisor = null,
      includeCliTitles = true,
      now = () => Date.now(),
      logger = null,
    } = {}
  ) {
    this.config = config;
    this.now = now;
    this.includeCliTitles = includeCliTitles;
    this.logger =
      logger ||
      ((level, msg) => {
        const ts = new Date().toISOString();
        process.stderr.write(`[${ts}] [${level}] ${msg}\n`);
      });

    this.lark = larkClient || new LarkClient({ larkBin: config.larkBin });
    this.state =
      stateStore ||
      new StateStore(config.stateDir, {
        dedupRetentionMs: config.dedupRetentionMs,
        now,
        recoverOnLoad: false,
      });
    this.lock = instanceLock || new InstanceLock(config.stateDir);
    this.runAgyTurnImpl = runAgyTurnImpl;
    this.discoverSessionsImpl = discoverSessionsImpl;
    this.createSupervisor = createSupervisor;

    // Active run map keyed by scopeKey
    this.activeRuns = new Map();
    // Conversation-level single-flight lock: conversationId -> scopeKey
    this.activeConversations = new Map();
    // Post-turn background swarm watchers: conversationId -> { watcher, stop }
    this.postTurnWatchers = new Map();
    // Post-turn background evolve watchers: runKey -> { watcher, stop, scopeKey }
    this.postTurnEvolveWatchers = new Map();
    // In-flight evolve runId reservations held in memory until launch commits (zero premature StateStore eviction)
    this.pendingEvolveReservations = new Map();
    // Monotonic ingress counter + verified-preview event sequence map to prevent same-ms/queued apply races
    this.eventIngressCounter = 0;
    this.verifiedPreviewEventSeq = new Map();
    // Serialized per-scope command queue + pending count, stop epoch & ingestSeq stop watermark
    this.scopeChains = new Map();
    this.scopePendingCount = new Map();
    this.scopeStopEpoch = new Map();
    this.scopeStopIngestSeq = new Map();
    this.supervisor = null;
    this.shutdownController = new AbortController();
    this.stopped = false;
  }

  async start() {
    if (this.config.errors.length > 0) {
      throw new Error(this.config.errors.join("\n"));
    }
    for (const w of this.config.warnings) {
      this.logger("warn", w);
    }

    // Acquire single-instance lock FIRST, then reload latest state.json from disk and recover!
    this.lock.acquire();
    this.state.reloadAndRecover();
    if (this.shutdownController.signal.aborted) this.shutdownController = new AbortController();
    this.stopped = false;

    const makeSupervisor =
      this.createSupervisor ||
      ((opts) => new EventConsumerSupervisor(opts));

    this.supervisor = makeSupervisor({
      larkBin: this.config.larkBin,
      eventKey: "im.message.receive_v1",
      readyTimeoutMs: this.config.readyTimeoutMs,
      watchdogIntervalMs: this.config.watchdogIntervalMs,
      larkClient: this.lark,
      isPriorityEvent: (evt) => {
        if (!evt || typeof evt !== "object") return false;
        const txt = stripMentions(evt.content, evt.mentions);
        return parseCommand(txt).type === "stop";
      },
      onEvent: (event, meta) => this.handleIncomingEvent(event, meta),
      onReady: ({ eventKey, reconnectCount }) => {
        this.logger(
          "info",
          reconnectCount > 0
            ? `Reconnected to ${eventKey} (reconnect #${reconnectCount}).`
            : `Listening on ${eventKey} (fail-closed allowlist: ${this.config.allowedOpenIds.length} user(s)).`
        );
      },
      onReconnect: ({ reconnectCount }) => {
        this.#notifyActiveChatsOfReconnect(reconnectCount);
      },
      onDropped: ({ delta, totalDropped }) => {
        this.logger("warn", `lark-cli event bus dropped ${delta} event(s) (total: ${totalDropped}).`);
      },
      onFatal: (err) => {
        this.logger("error", `Fatal event consumer error: ${err.message}`);
      },
      onLog: (level, msg) => this.logger(level, msg),
    });

    try {
      await this.supervisor.start();
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.shutdownController.abort();
    this.logger("info", "Shutting down Feishu bridge...");

    // 1. Synchronously abort ALL active runs, live watchers, and post-turn watchers FIRST
    //    so nothing can emit new worker cards while awaiting supervisor / handler teardown!
    const runWaits = [];
    for (const run of this.activeRuns.values()) {
      run.queuedPrompt = null;
      run.stoppedByUser = true;
      run.abortController.abort();
      void run.watcher?.stop({ abort: true });
      void run.evolveWatcher?.stop({ abort: true });
      if (run.completionPromise) {
        runWaits.push(run.completionPromise.catch(() => {}));
      }
    }
    const postWatcherStopPromise = Promise.allSettled([
      this.#stopAllPostTurnWatchers(),
      this.#stopAllPostTurnEvolveWatchers(),
    ]);

    // 2. Stop event ingestion and drain all active in-flight event handlers.
    if (this.supervisor) {
      await this.supervisor.stop();
    }

    // 3. Drain any serialized per-scope command chains.
    if (this.scopeChains.size > 0) {
      await Promise.allSettled([...this.scopeChains.values()]);
    }

    // 4. Wait for post-turn watchers and active runs (including any spawned during drain) to finish.
    await postWatcherStopPromise;
    await this.#stopAllPostTurnWatchers();
    await this.#stopAllPostTurnEvolveWatchers();
    for (const run of this.activeRuns.values()) {
      run.queuedPrompt = null;
      run.stoppedByUser = true;
      run.abortController.abort();
      void run.watcher?.stop({ abort: true });
      void run.evolveWatcher?.stop({ abort: true });
      if (run.completionPromise && !runWaits.includes(run.completionPromise)) {
        runWaits.push(run.completionPromise.catch(() => {}));
      }
    }
    if (runWaits.length > 0) {
      await Promise.allSettled(runWaits);
    }

    this.activeRuns.clear();
    this.activeConversations.clear();
    this.lock.release();
    this.logger("info", "Feishu bridge stopped cleanly.");
  }

  /**
   * Fail-closed authorization check BEFORE any dedup/state/dispatch side effect.
   */
  authorizeEvent(event) {
    if (!event || typeof event !== "object") {
      return { ok: false, reason: "invalid_event" };
    }
    if (event.sender_type && event.sender_type !== "user") {
      return { ok: false, reason: "non_user_sender" };
    }
    if (!event.sender_id || !event.chat_id || !event.message_id) {
      return { ok: false, reason: "missing_required_fields" };
    }
    const msgType = event.message_type || event.msg_type || "text";
    if (event.update_time && event.create_time && event.update_time !== event.create_time) {
      const createMs = Number(event.create_time);
      const updateMs = Number(event.update_time);
      // Feishu server-side normalization on newly created `post` (rich-text) messages
      // frequently bumps `update_time` by ~50–500ms after `create_time` (e.g. +102ms).
      // Only treat it as an edit when timestamps are non-numeric or drift beyond the grace window.
      const editThresholdMs = msgType === "post" ? 5_000 : 1_000;
      const isServerPostProcessing =
        Number.isFinite(createMs) &&
        Number.isFinite(updateMs) &&
        updateMs >= createMs &&
        updateMs - createMs < editThresholdMs;
      if (!isServerPostProcessing) {
        return { ok: false, reason: "message_edit" };
      }
    }

    const senderAllowed = this.config.allowedOpenIds.includes(event.sender_id);
    if (!senderAllowed) {
      return { ok: false, reason: "sender_not_allowed" };
    }

    const chatType = event.chat_type || "p2p";
    if (chatType === "group") {
      if (!this.config.allowGroups) {
        return { ok: false, reason: "groups_disabled" };
      }
      if (!this.config.allowedChatIds.includes(event.chat_id)) {
        return { ok: false, reason: "group_chat_not_allowed" };
      }
      if (!hasStructuredBotMention(event, this.config.botOpenId)) {
        return { ok: false, reason: "missing_bot_mention" };
      }
    } else if (
      this.config.allowedChatIds.length > 0 &&
      !this.config.allowedChatIds.includes(event.chat_id)
    ) {
      return { ok: false, reason: "chat_not_allowed" };
    }

    if (msgType !== "text" && msgType !== "post") {
      return { ok: false, reason: "unsupported_message_type" };
    }

    return { ok: true };
  }

  #getEarliestOtherPendingNewStartMs(scopeKey) {
    let earliest = null;
    for (const [otherScope, run] of this.activeRuns.entries()) {
      if (otherScope === scopeKey) continue;
      // Include stopped-but-unresolved fresh runs too while `agy` is still tearing down!
      if (!run.conversationId) {
        earliest = earliest === null ? run.startedAt : Math.min(earliest, run.startedAt);
      }
    }
    return earliest;
  }

  /**
   * Cross-scope session visibility rule:
   * - Group chats ONLY see sessions created/owned in that exact group scope.
   * - DM (p2p) chats see sessions owned by that DM scope PLUS untracked local `agy` sessions,
   *   excluding sessions owned by other users/groups OR fresh unowned DBs created while another
   *   scope has an active `/new` run awaiting `onInit`.
   */
  #isSessionVisibleToScope(item, scopeKey, event) {
    // Always consult latest in-memory StateStore ownership (never stale pre-discovery metadata!).
    const liveTracked = item?.conversationId ? this.state.getSession(item.conversationId) : null;
    const ownerScopeKey =
      liveTracked?.ownerScopeKey ||
      liveTracked?.scopeKey ||
      item?.ownerScopeKey ||
      "";

    const chatType = event.chat_type || "p2p";
    if (chatType === "group") {
      return ownerScopeKey === scopeKey;
    }
    if (!ownerScopeKey) {
      const otherPendingStart = this.#getEarliestOtherPendingNewStartMs(scopeKey);
      if (otherPendingStart !== null) {
        const itemMtime = Number(item?.updatedAt) || 0;
        // Hide unowned DBs created/modified around another scope's pending `/new` launch!
        if (itemMtime === 0 || itemMtime >= otherPendingStart - 5_000) {
          return false;
        }
      }
      return true;
    }
    return ownerScopeKey === scopeKey;
  }

  async #stopPostTurnWatcher(conversationId) {
    if (!conversationId) return;
    const entry = this.postTurnWatchers.get(conversationId);
    if (!entry) return;
    this.postTurnWatchers.delete(conversationId);
    await entry.stop({ abort: true }).catch(() => {});
  }

  async #stopPostTurnWatchersForScope(scopeKey) {
    const matches = [];
    for (const [cid, entry] of this.postTurnWatchers.entries()) {
      if (entry.scopeKey === scopeKey) {
        this.postTurnWatchers.delete(cid);
        matches.push(entry);
      }
    }
    if (matches.length > 0) {
      await Promise.allSettled(matches.map((e) => e.stop({ abort: true }).catch(() => {})));
    }
    return matches.length;
  }

  async #stopAllPostTurnWatchers() {
    const entries = [...this.postTurnWatchers.values()];
    this.postTurnWatchers.clear();
    await Promise.allSettled(entries.map((e) => e.stop({ abort: true }).catch(() => {})));
  }

  async #stopPostTurnEvolveWatcher(runId,repo) {
    if (!runId) return;
    const runKey=this.state.evolveRunKey(runId,repo);
    const entry = this.postTurnEvolveWatchers.get(runKey);
    if (!entry) return;
    this.postTurnEvolveWatchers.delete(runKey);
    await entry.stop({ abort: true }).catch(() => {});
  }

  async #stopPostTurnEvolveWatchersForScope(scopeKey) {
    const matches = [];
    for (const [rid, entry] of this.postTurnEvolveWatchers.entries()) {
      if (entry.scopeKey === scopeKey) {
        this.postTurnEvolveWatchers.delete(rid);
        matches.push(entry);
      }
    }
    if (matches.length > 0) {
      await Promise.allSettled(matches.map((e) => e.stop({ abort: true }).catch(() => {})));
    }
    return matches.length;
  }

  async #stopAllPostTurnEvolveWatchers() {
    const entries = [...this.postTurnEvolveWatchers.values()];
    this.postTurnEvolveWatchers.clear();
    await Promise.allSettled(entries.map((e) => e.stop({ abort: true }).catch(() => {})));
  }

  #eventScopeKey(event) {
    if (!event || !event.chat_id || !event.sender_id) return "";
    return buildScopeKey({
      botProfile: this.config.botProfile,
      chatId: event.chat_id,
      chatType: event.chat_type || "p2p",
      senderId: event.sender_id,
      threadId: event.thread_id || "",
    });
  }

  #currentIngressHead() {
    return Math.max(
      this.eventIngressCounter,
      this.supervisor?.getLatestIngestSeq?.() || 0
    );
  }

  /**
   * Entry point for every incoming `im.message.receive_v1` event.
   */
  async handleIncomingEvent(event, { ingestSeq = 0, ingressAt = 0 } = {}) {
    const receivedAt = ingressAt > 0 ? ingressAt : this.now();
    const eventSeq = ingestSeq > 0 ? ingestSeq : ++this.eventIngressCounter;
    if (eventSeq > this.eventIngressCounter) {
      this.eventIngressCounter = eventSeq;
    }
    if (this.stopped) {
      return { handled: false, reason: "bridge_stopping" };
    }

    const auth = this.authorizeEvent(event);
    if (!auth.ok) {
      if (auth.reason !== "non_user_sender") {
        this.logger(
          "info",
          `Ignored incoming event (${auth.reason}): msg=${event?.message_id || "?"} type=${event?.message_type || event?.msg_type || "?"}`
        );
      }
      return { handled: false, reason: auth.reason };
    }

    if (!this.state.claimMessage(event.message_id, event.chat_id)) {
      return { handled: false, reason: "duplicate_message" };
    }

    const scopeKey = this.#eventScopeKey(event);
    const sanitizedText = stripMentions(event.content, event.mentions);
    const parsed = parseCommand(sanitizedText);

    // `/stop` bumps the scope's stop epoch & ingestSeq watermark immediately, purges any
    // earlier queued supervisor events for this scope, aborts any active run + live watcher!
    if (parsed.type === "stop") {
      try {
        await this.#handleStop(scopeKey, event, ingestSeq);
        this.state.completeMessage(event.message_id, "done");
        return { handled: true, command: "stop" };
      } catch (err) {
        this.state.completeMessage(event.message_id, "error");
        this.logger("error", `/stop failed: ${err.message}`);
        return { handled: false, reason: "stop_error" };
      }
    }

    // If a priority `/stop` with a higher ingestSeq already ran while this earlier event was
    // waiting in `supervisor.queue`, cancel it immediately before it can sample the new epoch!
    const stopSeq = this.scopeStopIngestSeq.get(scopeKey) || 0;
    if (ingestSeq > 0 && ingestSeq < stopSeq) {
      this.state.completeMessage(event.message_id, "cancelled");
      return { handled: true, command: "cancelled_by_stop" };
    }

    const myEpoch = this.scopeStopEpoch.get(scopeKey) || 0;
    this.scopePendingCount.set(scopeKey, (this.scopePendingCount.get(scopeKey) || 0) + 1);

    const prev = this.scopeChains.get(scopeKey) || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        if (this.stopped) return;
        if ((this.scopeStopEpoch.get(scopeKey) || 0) !== myEpoch) {
          this.state.completeMessage(event.message_id, "cancelled");
          return;
        }
        try {
          await this.#dispatchCommand(scopeKey, event, parsed, myEpoch, {
            ingressAt: receivedAt,
            ingressEventSeq: eventSeq,
          });
          this.state.completeMessage(event.message_id, "done");
        } catch (err) {
          this.state.completeMessage(event.message_id, "error");
          this.logger("error", `Command dispatch error: ${err.message}`);
          await this.#sendNoticeSafe(event.chat_id, {
            title: "❌ Bridge Error",
            template: "red",
            body: event.chat_type==="group" ? "Check the workspace and command locally." : err.message,
          });
        }
      })
      .finally(() => {
        const cur = (this.scopePendingCount.get(scopeKey) || 1) - 1;
        if (cur <= 0) {
          this.scopePendingCount.delete(scopeKey);
        } else {
          this.scopePendingCount.set(scopeKey, cur);
        }
      });

    this.scopeChains.set(scopeKey, next);
    await next;
    return { handled: true, command: parsed.type };
  }

  async #dispatchCommand(
    scopeKey,
    event,
    parsed,
    stopEpoch,
    { ingressAt = this.now(), ingressEventSeq = this.eventIngressCounter } = {}
  ) {
    const chatId = event.chat_id;

    switch (parsed.type) {
      case "empty":
      case "help": {
        const card = buildHelpCard({
          allowWorkspaces: this.config.allowedWorkspaces.length > 0,
          maxCardBytes: this.config.maxCardBytes,
        });
        await this.lark.sendCard({ chatId, card, signal: this.shutdownController.signal });
        return;
      }

      case "status":
        await this.#handleStatus(scopeKey, event);
        return;

      case "board":
        await this.#handleBoard(scopeKey, event, parsed.limit);
        return;

      case "sessions":
        await this.#handleResumePicker(scopeKey, event);
        return;

      case "cancel":
        await this.#handleCancel(scopeKey, event);
        return;

      case "cwd":
        await this.#handleCwd(scopeKey, event, parsed.path);
        return;

      case "model":
        await this.#handleModel(scopeKey, event, parsed);
        return;

      case "new":
        await this.#handleNew(scopeKey, event, parsed, stopEpoch, { ingressAt, ingressEventSeq });
        return;

      case "resume":
        if (!parsed.target) {
          await this.#handleResumePicker(scopeKey, event);
        } else {
          await this.#handleResumeSelect(scopeKey, event, parsed.target);
        }
        return;

      case "evolve":
        await this.#handleEvolve(scopeKey, event, parsed, stopEpoch, { ingressAt, ingressEventSeq });
        return;

      case "message":
        await this.#handleNaturalMessage(scopeKey, event, parsed, stopEpoch);
        return;

      default:
        await this.lark.sendCard({
          chatId,
          signal: this.shutdownController.signal,
          card: buildHelpCard({
            allowWorkspaces: this.config.allowedWorkspaces.length > 0,
            maxCardBytes: this.config.maxCardBytes,
          }),
        });
    }
  }

  async #handleStop(scopeKey, event, ingestSeq = 0) {
    // Synchronously bump stop epoch & ingestSeq watermark, purge queued supervisor events
    // for this scope, clear armed `/new` state, and abort active run + its live watcher BEFORE any await!
    this.scopeStopEpoch.set(scopeKey, (this.scopeStopEpoch.get(scopeKey) || 0) + 1);
    if (ingestSeq > 0) {
      const prevSeq = this.scopeStopIngestSeq.get(scopeKey) || 0;
      if (ingestSeq > prevSeq) this.scopeStopIngestSeq.set(scopeKey, ingestSeq);
    }
    const purgedFromSupervisor =
      this.supervisor?.cancelQueued?.(
        (qEvt, qSeq) =>
          (ingestSeq <= 0 || qSeq < ingestSeq) && this.#eventScopeKey(qEvt) === scopeKey
      ) || 0;

    const wasArmed = this.state.isScopeArmed(scopeKey);
    if (wasArmed) {
      this.state.clearArmed(scopeKey);
    }

    const run = this.activeRuns.get(scopeKey);
    const hadQueued = Boolean(run?.queuedPrompt);
    if (run) {
      run.queuedPrompt = null;
      run.stoppedByUser = true;
      run.abortController.abort();
      void run.watcher?.stop({ abort: true });
      void run.evolveWatcher?.stop({ abort: true });
    }

    // Trigger post-turn watcher aborts synchronously BEFORE any await!
    const postWatchersPromise = this.#stopPostTurnWatchersForScope(scopeKey);
    const postEvolveWatchersPromise = this.#stopPostTurnEvolveWatchersForScope(scopeKey);
    const scope = this.state.getScope(scopeKey, this.config.defaultCwd);
    const activePostPromise = scope.activeConversationId
      ? this.#stopPostTurnWatcher(scope.activeConversationId)
      : Promise.resolve();
    const activeEvolvePostPromise = scope.activeEvolveRunId
      ? this.#stopPostTurnEvolveWatcher(scope.activeEvolveRunId, scope.activeEvolveRepo)
      : Promise.resolve();
    const [stoppedWatchers, stoppedEvolveWatchers] = await Promise.all([
      postWatchersPromise,
      postEvolveWatchersPromise,
      activePostPromise,
      activeEvolvePostPromise,
    ]);

    const evolveHint = this.#buildActiveEvolveStopHint(scopeKey, event);

    if (!run) {
      const hadPending = (this.scopePendingCount.get(scopeKey) || 0) > 0 || purgedFromSupervisor > 0;
      if (hadPending || stoppedWatchers > 0 || stoppedEvolveWatchers > 0 || wasArmed) {
        await this.#sendNoticeSafe(event.chat_id, {
          title: "🛑 Cancelled Pending Operation",
          template: "grey",
          body: hadPending
            ? "Cancelled the pending launch before it started."
            : wasArmed
              ? "Disarmed pending `/new` session."
              : "Stopped background Swarm / Evolution monitoring.",
          hint: evolveHint,
        });
        return;
      }
      await this.#sendNoticeSafe(event.chat_id, {
        title: "ℹ️ Nothing Running",
        template: "grey",
        body: "There is no active Swarm turn to stop in this session.",
        hint: evolveHint,
      });
      return;
    }

    await this.#sendNoticeSafe(event.chat_id, {
      title: "🛑 Stopping Active Turn",
      template: "grey",
      body: hadQueued
        ? "Sent stop signal to the active process group and cleared the queued follow-up. The conversation remains resumable."
        : "Sent stop signal to the active process group. The conversation remains resumable.",
      hint: evolveHint,
    });
  }

  async #handleCancel(scopeKey, event) {
    const run = this.activeRuns.get(scopeKey);
    if (!run || !run.queuedPrompt) {
      await this.#sendNoticeSafe(event.chat_id, {
        title: "ℹ️ No Queued Follow-Up",
        template: "grey",
        body: "There is no queued follow-up message to cancel.",
      });
      return;
    }
    run.queuedPrompt = null;
    run.refreshDashboard?.("Queued follow-up cleared.");
    await this.#sendNoticeSafe(event.chat_id, {
      title: "🗑️ Queued Message Cleared",
      template: "blue",
      body: "Cleared the queued follow-up. The currently running turn continues unaffected.",
    });
  }

  async #handleCwd(scopeKey, event, requestedPath) {
    const scope = this.state.getScope(scopeKey, this.config.defaultCwd);
    if (!requestedPath) {
      const activeCwd = scope.activeCwd || this.config.defaultCwd;
      await this.#sendNoticeSafe(event.chat_id, {
        title: "📁 Current Workspace",
        template: "blue",
        body: `\`${event.chat_type==="group"?"workspace":basename(activeCwd)}\``,
        hint:
          this.config.allowedWorkspaces.length > 0
            ? "Use `/cwd <path>` to switch within allowed workspace roots."
            : "Remote workspace switching is disabled (`FEISHU_ALLOWED_WORKSPACES` is unset).",
      });
      return;
    }

    if (this.activeRuns.has(scopeKey)) {
      await this.#sendNoticeSafe(event.chat_id, {
        title: "⏳ Session Busy",
        template: "orange",
        body: "Cannot change workspace while a turn is running. Send `/stop` first.",
      });
      return;
    }

    const check = resolveAllowedWorkspace(requestedPath, {
      allowedWorkspaces: this.config.allowedWorkspaces,
      defaultCwd: this.config.defaultCwd,
      homeDir: this.config.homeDir,
      rootsAlreadyCanonical: true,
    });
    if (!check.ok) {
      await this.#sendNoticeSafe(event.chat_id, {
        title: "🚫 Workspace Not Allowed",
        template: "red",
        body: event.chat_type==="group" ? "Check the workspace and command locally." : check.error,
      });
      return;
    }

    this.state.setScopeCwd(scopeKey, check.path);
    await this.#sendNoticeSafe(event.chat_id, {
      title: "📁 Workspace Updated",
      template: "green",
      body: `Active workspace set to \`${event.chat_type==="group"?"workspace":basename(check.path)}\`.`,
    });
  }

  #resolveScopeModel(scope) {
    const hasModelOverride = Boolean(scope?.activeModel);
    const hasEffortOverride = scope?.activeEffort !== null && scope?.activeEffort !== undefined;
    const model = hasModelOverride ? scope.activeModel : this.config.agyModel || "";
    const effort = hasEffortOverride ? scope.activeEffort : this.config.agyEffort || "";
    return {
      model,
      effort,
      hasOverride: hasModelOverride || hasEffortOverride,
    };
  }

  async #handleModel(scopeKey, event, parsed) {
    const scope = this.state.getScope(scopeKey, this.config.defaultCwd);
    if (parsed.error) {
      await this.#sendNoticeSafe(event.chat_id, {
        title: "⚠️ Invalid /model Command",
        template: "red",
        body: event.chat_type==="group" ? "Check the workspace and command locally." : parsed.error,
        hint: "Examples: `/model gemini-4-hydrogen medium`, `/model gemini-4-hydrogen-medium`, `/model --effort low`, `/model reset`",
      });
      return;
    }

    if (parsed.reset) {
      this.state.resetScopeModel(scopeKey);
      const effective = this.#resolveScopeModel(this.state.getScope(scopeKey, this.config.defaultCwd));
      const modelLabel = effective.model || "(agy CLI default)";
      const effortLabel = effective.effort || "(default)";
      await this.#sendNoticeSafe(event.chat_id, {
        title: "🎛️ Coordinator Model Reset",
        template: "green",
        body: `Restored default coordinator model:\n- **Model**: \`${modelLabel}\`\n- **Effort**: \`${effortLabel}\``,
        hint: this.activeRuns.has(scopeKey)
          ? "A turn is currently running; this takes effect on the next turn (send `/stop` first to interrupt now)."
          : "Takes effect immediately on your next message or `/new` session.",
      });
      return;
    }

    if (!parsed.model && !parsed.effortExplicit) {
      const effective = this.#resolveScopeModel(scope);
      const modelLabel = effective.model || "(agy CLI default)";
      const effortLabel = effective.effort || "(default)";
      const sourceLabel = effective.hasOverride ? "chat override" : "bridge `.env` default";
      await this.#sendNoticeSafe(event.chat_id, {
        title: "🎛️ Current Coordinator Model",
        template: "blue",
        body: [
          `- **Model**: \`${modelLabel}\``,
          `- **Effort**: \`${effortLabel}\``,
          `- **Source**: ${sourceLabel}`,
        ].join("\n"),
        hint: [
          "Switch manually anytime:",
          "- `/model gemini-4-hydrogen medium` (or `/model gemini-4-hydrogen-medium`)",
          "- `/model gemini-4-neon low` / `/model --effort high`",
          "- `/model reset` — restore `.env` default",
        ].join("\n"),
      });
      return;
    }

    const patch = {};
    if (parsed.model) {
      patch.model = parsed.model;
      if (parsed.effortExplicit) {
        patch.effort = parsed.effort;
      } else if (/(?:-(?:none|low|medium|high|xhigh|max))$/.test(parsed.model)) {
        // Full variant slug (e.g. gemini-4-hydrogen-medium) carries its own effort; clear any stale effort override.
        patch.effort = "";
      }
    } else if (parsed.effortExplicit) {
      patch.effort = parsed.effort;
    }

    this.state.setScopeModel(scopeKey, patch);
    const updated = this.#resolveScopeModel(this.state.getScope(scopeKey, this.config.defaultCwd));
    const modelLabel = updated.model || "(agy CLI default)";
    const effortLabel = updated.effort || "(default)";

    await this.#sendNoticeSafe(event.chat_id, {
      title: "🎛️ Coordinator Model Updated",
      template: "green",
      body: `- **Model**: \`${modelLabel}\`\n- **Effort**: \`${effortLabel}\``,
      hint: this.activeRuns.has(scopeKey)
        ? "A turn is currently running; this takes effect on the next turn (send `/stop` first if you want to abort now)."
        : "Takes effect immediately on your next message, `/resume`, or `/new` session.",
    });
  }

  async #handleStatus(scopeKey, event) {
    const scope = this.state.getScope(scopeKey, this.config.defaultCwd);
    const run = this.activeRuns.get(scopeKey);
    const cid = run?.conversationId || scope.activeConversationId;
    const tracked = cid ? this.state.getSession(cid) : null;
    const swarm = cid ? readSwarmMetadata(this.config.agyHome, cid) : null;
    const recent = cid ? readRecentBoardEntries(this.config.agyHome, cid, 1) : [];
    const armed = this.state.isScopeArmed(scopeKey);

    if (!cid && !armed) {
      await this.#sendNoticeSafe(event.chat_id, {
        title: "ℹ️ No Active Session",
        template: "grey",
        body: "No session is currently selected.\nSend `/new <task>` to start a Swarm, or `/resume` to pick an existing conversation.",
      });
      return;
    }

    if (!cid && armed) {
      await this.#sendNoticeSafe(event.chat_id, {
        title: "🟢 Armed for New Swarm",
        template: "wathet",
        body: `Ready to start a fresh \`/all-in-1-swarm\` session in \`${event.chat_type==="group"?"workspace":basename(scope.armedCwd || this.config.defaultCwd)}\`.\nSend your task now.`,
      });
      return;
    }

    const status = run
      ? run.permissionPrompt
        ? "blocked"
        : "running"
      : tracked?.status || "idle";
    const elapsedSec = run ? Math.floor((this.now() - run.startedAt) / 1000) : 0;

    let evolveSnap = run?.evolveSnapshot || null;
    if (!evolveSnap && scope.activeEvolveRunId && this.#isEvolveRunVisibleToScope(scope.activeEvolveRunId, scopeKey, event)) {
      const evoRepo = scope.activeEvolveRepo || run?.cwd || tracked?.cwd || scope.activeCwd || this.config.defaultCwd;
      const evoRead = readEvolveRunPublic(this.config.evolveStateDir, evoRepo, scope.activeEvolveRunId);
      if (evoRead.ok && evoRead.snapshot) {
        const minRev = this.state.getEvolveMinRev(scopeKey, scope.activeEvolveRunId,evoRepo);
        if (minRev < 0 || evoRead.snapshot.rev >= minRev) {
          evolveSnap = evoRead.snapshot;
          if (evoRead.snapshot.rev > minRev) {
            this.state.updateEvolveWatermark(scopeKey, scope.activeEvolveRunId, {
              lastRev: evoRead.snapshot.rev,
            },evoRepo);
          }
        }
      }
    }

    const card = buildDashboardCard({group:event.chat_type==="group",
      status: status === "idle" ? "done" : status,
      title: swarm?.swarmTitle || tracked?.title || "Active Session",
      goal: swarm?.plan?.goal || null,
      conversationId: cid,
      cwd: run?.cwd || tracked?.cwd || scope.activeCwd || this.config.defaultCwd,
      elapsedSec,
      members: swarm?.members || {},
      latestEntry: recent[0] || null,
      evolve: event.chat_type==="group" && evolveSnap ? groupSnapshot(evolveSnap) : evolveSnap,
      queuedCount: run?.queuedPrompt ? 1 : 0,
      permissionPrompt: run?.permissionPrompt || "",
      maxCardBytes: this.config.maxCardBytes,
    });
    await this.lark.sendCard({ chatId: event.chat_id, card, signal: this.shutdownController.signal });
  }

  async #handleBoard(scopeKey, event, limit) {
    const scope = this.state.getScope(scopeKey, this.config.defaultCwd);
    const run = this.activeRuns.get(scopeKey);
    const cid = run?.conversationId || scope.activeConversationId;
    if (!cid) {
      await this.#sendNoticeSafe(event.chat_id, {
        title: "ℹ️ No Active Session",
        template: "grey",
        body: "Select a session with `/resume` or start one with `/new <task>` first.",
      });
      return;
    }
    const swarm = readSwarmMetadata(this.config.agyHome, cid);
    const entries = readRecentBoardEntries(this.config.agyHome, cid, limit);
    if(event.chat_type==="group") return this.#sendNoticeSafe(event.chat_id,{
      title:"Worker board",body:entries.length+" recent entries. Review details locally.",template:"grey"});
    const card = buildBoardSummaryCard({
      conversationId: cid,
      title: swarm.swarmTitle || swarm.goalTitle || cid.slice(0, 8),
      entries,
      maxCardBytes: this.config.maxCardBytes,
    });
    await this.lark.sendCard({ chatId: event.chat_id, card, signal: this.shutdownController.signal });
  }

  async #discoverVisibleSessions(scopeKey, event, limit) {
    const all = await this.discoverSessionsImpl({
      agyHome: this.config.agyHome,
      agyBin: this.config.agyBin,
      trackedSessions: this.state.listTrackedSessions(),
      limit: 0,
      includeCliTitles: this.includeCliTitles,
      env: { ...process.env, AGY_HOME: this.config.agyHome },
    });
    const visible = all.filter((item) => this.#isSessionVisibleToScope(item, scopeKey, event));
    return limit > 0 ? visible.slice(0, limit) : visible;
  }

  async #handleResumePicker(scopeKey, event) {
    const scope = this.state.getScope(scopeKey, this.config.defaultCwd);
    const items = await this.#discoverVisibleSessions(scopeKey, event, 10);

    const nonce = randomBytes(2).toString("hex");
    const ttlMinutes = Math.max(1, Math.round(this.config.pickerTtlMs / 60_000));
    const { card, displayedItems } = buildSessionPickerCardWithMeta({
      items:event.chat_type==="group"?items.map(x=>({...x,title:"Swarm session"})):items,
      activeConversationId: scope.activeConversationId,
      nonce,
      ttlMinutes,
      nowMs: this.now(),
      maxCardBytes: this.config.maxCardBytes,
    });

    const sent = await this.lark.sendCard({ chatId: event.chat_id, card, signal: this.shutdownController.signal });
    if (displayedItems.length > 0) {
      this.state.savePickerSnapshot(scopeKey, {
        messageId: sent.messageId,
        nonce,
        items: displayedItems,
      });
    } else {
      this.state.clearLastPicker(scopeKey);
    }
  }

  async #handleResumeSelect(scopeKey, event, target) {
    if (this.activeRuns.has(scopeKey)) {
      await this.#sendNoticeSafe(event.chat_id, {
        title: "⏳ Session Busy",
        template: "orange",
        body: "Cannot switch sessions while a turn is running. Send `/stop` first.",
      });
      return;
    }

    let selected = null;
    // Only 1–2 digit numbers represent picker indices (1..10); longer numeric strings like
    // `12345678` are treated as UUID prefixes!
    const numericMatch = /^\d{1,2}$/.test(target);

    if (numericMatch) {
      const idx = Number.parseInt(target, 10) - 1;
      const resolved = this.state.resolvePickerSnapshot(scopeKey, {
        replyToMessageId: event.reply_to || "",
        rootId: event.root_id || "",
        ttlMs: this.config.pickerTtlMs,
      });
      if (!resolved) {
        await this.#sendNoticeSafe(event.chat_id, {
          title: "ℹ️ Session List Not Found",
          template: "orange",
          body: "Send `/resume` first to view the numbered session list, or pass an ID prefix (≥6 chars).",
        });
        return;
      }
      if (resolved.evicted) {
        await this.#sendNoticeSafe(event.chat_id, {
          title: "⌛ Session List Superseded",
          template: "orange",
          body: "That `/resume` list has been superseded by newer lists. Send `/resume` to refresh before choosing a number.",
        });
        return;
      }
      if (resolved.expired) {
        await this.#sendNoticeSafe(event.chat_id, {
          title: "⌛ Session Picker Expired",
          template: "orange",
          body: "That `/resume` list has expired. Send `/resume` again to refresh the list.",
        });
        return;
      }
      selected = resolved.snapshot.items[idx] || null;
      if (!selected) {
        await this.#sendNoticeSafe(event.chat_id, {
          title: "❌ Invalid Selection",
          template: "red",
          body: `Number \`${target}\` is out of range (1–${resolved.snapshot.items.length}).`,
        });
        return;
      }

      // Re-verify the chosen conversation still exists on disk (or is a tracked session in this scope)
      // and satisfies visibility rules.
      const tracked = this.state.getSession(selected.conversationId);
      const onDisk = isConversationOnDisk(this.config.agyHome, selected.conversationId);
      if (!onDisk && !tracked) {
        await this.#sendNoticeSafe(event.chat_id, {
          title: "❌ Session Unavailable",
          template: "red",
          body: `Session \`${selected.conversationId.slice(0, 8)}\` is no longer present on disk. Send \`/resume\` to refresh.`,
        });
        return;
      }
      if (
        tracked &&
        !this.#isSessionVisibleToScope(
          { ownerScopeKey: tracked.ownerScopeKey || tracked.scopeKey || "" },
          scopeKey,
          event
        )
      ) {
        await this.#sendNoticeSafe(event.chat_id, {
          title: "🚫 Session Not Accessible",
          template: "red",
          body: "That session belongs to a different chat scope.",
        });
        return;
      }
      if (tracked?.cwd && !selected.cwd) {
        selected = { ...selected, cwd: tracked.cwd };
      }
    } else {
      const cleaned = target.trim().toLowerCase();
      if (cleaned.length < MIN_PREFIX_LENGTH || !/^[0-9a-f-]+$/i.test(cleaned)) {
        await this.#sendNoticeSafe(event.chat_id, {
          title: "❌ Invalid Session Prefix",
          template: "red",
          body: `Pass a picker number (e.g. \`/resume 1\`) or at least ${MIN_PREFIX_LENGTH} hex characters of the conversation ID.`,
        });
        return;
      }
      const allVisible = await this.#discoverVisibleSessions(scopeKey, event, 0);
      const matches = allVisible.filter(
        (s) => s.resumable && s.conversationId.toLowerCase().startsWith(cleaned)
      );
      if (matches.length === 0) {
        await this.#sendNoticeSafe(event.chat_id, {
          title: "❌ Session Not Found",
          template: "red",
          body: `No accessible resumable session starts with \`${cleaned}\`. Send \`/resume\` to list available sessions.`,
        });
        return;
      }
      if (matches.length > 1) {
        await this.#sendNoticeSafe(event.chat_id, {
          title: "⚠️ Ambiguous Session Prefix",
          template: "orange",
          body: `Multiple sessions match \`${cleaned}\`. Provide more characters or choose by number via \`/resume\`.`,
        });
        return;
      }
      selected = matches[0];
    }

    // Synchronous post-discovery ownership & pending-`/new` check (zero await until attachSessionAtomic!)
    const latestTracked = this.state.getSession(selected.conversationId);
    if (
      !this.#isSessionVisibleToScope(
        {
          conversationId: selected.conversationId,
          updatedAt: selected.updatedAt || 0,
          ownerScopeKey: latestTracked?.ownerScopeKey || latestTracked?.scopeKey || "",
        },
        scopeKey,
        event
      )
    ) {
      await this.#sendNoticeSafe(event.chat_id, {
        title: "🚫 Session Not Accessible",
        template: "red",
        body: "That session is owned by a different chat scope or is still initializing elsewhere.",
      });
      return;
    }

    const lockedBy = this.activeConversations.get(selected.conversationId);
    if (lockedBy && lockedBy !== scopeKey) {
      await this.#sendNoticeSafe(event.chat_id, {
        title: "⏳ Session Active Elsewhere",
        template: "orange",
        body: `Session \`${selected.conversationId.slice(0, 8)}\` is currently running in another chat or thread.`,
      });
      return;
    }

    // Validate workspace strictly: if the resumed session has a saved cwd outside allowed roots, REFUSE.
    const scope = this.state.getScope(scopeKey, this.config.defaultCwd);
    let sessionCwd = scope.activeCwd || this.config.defaultCwd;
    const savedCwd = latestTracked?.cwd || selected.cwd || "";
    if (savedCwd) {
      const check = revalidateWorkspaceForSpawn(savedCwd, this.config);
      if (!check.ok) {
        await this.#sendNoticeSafe(event.chat_id, {
          title: "🚫 Resumed Workspace Not Allowed",
          template: "red",
          body: event.chat_type==="group" ? "Check the workspace and command locally." : `Cannot resume \`${selected.conversationId.slice(0, 8)}\`: ${check.error}`,
        });
        return;
      }
      sessionCwd = check.path;
    }

    const swarm = readSwarmMetadata(this.config.agyHome, selected.conversationId);
    const recent = readRecentBoardEntries(this.config.agyHome, selected.conversationId, 1);

    // Preserve existing delivery watermark if this bridge already tracked the session;
    // only seed lastSeq to current board tail for brand-new historical imports so we
    // never skip undelivered entries on tracked sessions OR spam 100 historical posts!
    const existingWatermark = latestTracked?.boardWatermark;
    const nextWatermark = existingWatermark
      ? existingWatermark
      : { dev: 0, ino: 0, offset: 0, lastSeq: swarm.lastSeq || 0 };

    // Atomically persist BOTH scope active session AND session ownership in one save()!
    this.state.attachSessionAtomic(scopeKey, selected.conversationId, sessionCwd, {
      title: swarm.swarmTitle || swarm.goalTitle || selected.title || "",
      ownerScopeKey: latestTracked?.ownerScopeKey || scopeKey,
      ownerOpenId: latestTracked?.ownerOpenId || event.sender_id,
      ownerChatType: latestTracked?.ownerChatType || event.chat_type || "p2p",
      status: "idle",
      boardWatermark: nextWatermark,
    });

    // Stop any post-turn watcher left running for a previously active session in this scope.
    await this.#stopPostTurnWatchersForScope(scopeKey);
    await this.#stopPostTurnEvolveWatchersForScope(scopeKey);

    // Sync active evolve run pointer with the resumed session if it owns one; otherwise clear stale pointer.
    if (latestTracked?.evolveRunId && this.#isEvolveRunVisibleToScope(latestTracked.evolveRunId, scopeKey, event,sessionCwd)) {
      const evoRec = this.state.getEvolveRun(latestTracked.evolveRunId,sessionCwd);
      this.state.setScopeActiveEvolve(scopeKey, {
        runId: latestTracked.evolveRunId,
        mode: latestTracked.evolveMode || evoRec?.mode || "evolve",
        repo: evoRec?.repo || sessionCwd,
      });
    } else {
      this.state.clearScopeActiveEvolve(scopeKey);
    }

    const card = buildDashboardCard({group:event.chat_type==="group",
      status: "done",
      title: `Resumed · ${swarm.swarmTitle || swarm.goalTitle || selected.title || selected.conversationId.slice(0, 8)}`,
      goal: swarm.plan?.goal || null,
      conversationId: selected.conversationId,
      cwd: sessionCwd,
      elapsedSec: 0,
      members: swarm.members || {},
      latestEntry: recent[0] || null,
      note: "Session attached. Send plain text directly to iterate on this session.",
      maxCardBytes: this.config.maxCardBytes,
    });
    await this.lark.sendCard({ chatId: event.chat_id, card, signal: this.shutdownController.signal });
  }

  async #handleNew(
    scopeKey,
    event,
    parsed,
    stopEpoch,
    { ingressAt = this.now(), ingressEventSeq = this.eventIngressCounter } = {}
  ) {
    if (parsed.cwdError) {
      await this.#sendNoticeSafe(event.chat_id, {
        title: "❌ Invalid `--cwd` Option",
        template: "red",
        body: event.chat_type==="group" ? "Check the workspace and command locally." : parsed.cwdError,
      });
      return;
    }
    if (this.activeRuns.has(scopeKey)) {
      await this.#sendNoticeSafe(event.chat_id, {
        title: "⏳ Session Busy",
        template: "orange",
        body: "A turn is currently running in this chat. Send `/stop` first before starting `/new`.",
      });
      return;
    }

    const scope = this.state.getScope(scopeKey, this.config.defaultCwd);
    let targetCwd = scope.activeCwd || this.config.defaultCwd;

    if (parsed.cwd) {
      const check = resolveAllowedWorkspace(parsed.cwd, {
        allowedWorkspaces: this.config.allowedWorkspaces,
        defaultCwd: this.config.defaultCwd,
        homeDir: this.config.homeDir,
        rootsAlreadyCanonical: true,
      });
      if (!check.ok) {
        await this.#sendNoticeSafe(event.chat_id, {
          title: "🚫 Workspace Not Allowed",
          template: "red",
          body: event.chat_type==="group" ? "Check the workspace and command locally." : check.error,
        });
        return;
      }
      targetCwd = check.path;
    }

    if (!parsed.task) {
      if ((this.scopeStopEpoch.get(scopeKey) || 0) !== stopEpoch) {
        return;
      }
      this.state.armScope(scopeKey, {
        ttlMs: this.config.armedTtlMs,
        cwd: targetCwd,
        defaultCwd: this.config.defaultCwd,
      });
      const ttlMin = Math.max(1, Math.round(this.config.armedTtlMs / 60_000));
      await this.#sendNoticeSafe(event.chat_id, {
        title: "🟢 Ready for New Swarm",
        template: "wathet",
        body: `Workspace: \`${event.chat_type==="group"?"workspace":basename(targetCwd)}\`\nSend your next message within **${ttlMin} minutes** to start a fresh \`/all-in-1-swarm\` session.`,
        hint: "Or send `/resume` to pick an existing conversation instead.",
      });
      if ((this.scopeStopEpoch.get(scopeKey) || 0) !== stopEpoch) {
        this.state.clearArmed(scopeKey);
      }
      return;
    }

    if (parsed.evolve) {
      await this.#handleEvolve(scopeKey, event, parsed.evolve, stopEpoch, {
        cwdOverride: targetCwd,
        ingressAt,
        ingressEventSeq,
      });
      return;
    }

    if ((this.scopeStopEpoch.get(scopeKey) || 0) !== stopEpoch) {
      return;
    }

    // Validate workspace BEFORE clearing the prior active session so a failed check preserves it!
    const wsCheck = revalidateWorkspaceForSpawn(targetCwd, this.config);
    if (!wsCheck.ok) {
      await this.#sendNoticeSafe(event.chat_id, {
        title: "🚫 Workspace Validation Failed",
        template: "red",
        body: event.chat_type==="group" ? "Check the workspace and command locally." : wsCheck.error,
      });
      return;
    }

    const prevCid = scope.activeConversationId;
    await this.#stopPostTurnEvolveWatchersForScope(scopeKey);
    this.state.clearScopeActiveSession(scopeKey);
    this.state.clearScopeActiveEvolve(scopeKey);
    this.state.clearArmed(scopeKey);

    const prompt = buildFreshSessionPrompt(parsed.task, {
      autoSwarmPrefix: this.config.autoSwarmPrefix,
    });
    await this.#launchTurn({
      scopeKey,
      event,
      prompt,
      displayTitle: summarizeDisplayTitle(parsed.task, { fallback: basename(wsCheck.path) }),
      conversationId: "",
      previousConversationIdToStop: prevCid,
      cwd: wsCheck.path,
      stopEpoch,
    });
  }

  async #handleNaturalMessage(scopeKey, event, parsed, stopEpoch) {
    const activeRun = this.activeRuns.get(scopeKey);
    if (activeRun) {
      if (activeRun.stoppedByUser || activeRun.abortController.signal.aborted) {
        await this.#sendNoticeSafe(event.chat_id, {
          title: "🛑 Stopping Previous Turn",
          template: "grey",
          body: "The previous turn is still shutting down. Wait a moment and resend your message.",
        });
        return;
      }
      if (this.config.busyPolicy === "queue") {
        if (activeRun.queuedPrompt) {
          await this.#sendNoticeSafe(event.chat_id, {
            title: "⏳ Busy — Queue Full (1/1)",
            template: "orange",
            body: "A turn is running and 1 follow-up is already queued.\nSend `/cancel` to clear the queued follow-up, or `/stop` to abort.",
          });
          return;
        }
        activeRun.queuedPrompt = {
          text: parsed.text,
          triggerEvent: event,
          stopEpoch: this.scopeStopEpoch.get(scopeKey) || 0,
        };
        activeRun.refreshDashboard?.("1 follow-up queued.");
        await this.#sendNoticeSafe(event.chat_id, {
          title: "⏳ Busy — Follow-Up Queued (1/1)",
          template: "orange",
          body: "Your message will run automatically right after the current turn finishes.\nSend `/cancel` to drop it, or `/stop` to abort now.",
        });
        return;
      }

      await this.#sendNoticeSafe(event.chat_id, {
        title: "⏳ Session Busy",
        template: "orange",
        body: "A Swarm turn is currently running. Wait for completion, or send `/status`, `/board`, or `/stop`.",
      });
      return;
    }

    if ((this.scopeStopEpoch.get(scopeKey) || 0) !== stopEpoch) {
      return;
    }

    const scope = this.state.getScope(scopeKey, this.config.defaultCwd);
    const armed = this.state.isScopeArmed(scopeKey);

    if (armed || parsed.explicitSwarm) {
      const targetCwd = (armed && scope.armedCwd) || scope.activeCwd || this.config.defaultCwd;
      const wsCheck = revalidateWorkspaceForSpawn(targetCwd, this.config);
      if (!wsCheck.ok) {
        await this.#sendNoticeSafe(event.chat_id, {
          title: "🚫 Workspace Validation Failed",
          template: "red",
          body: event.chat_type==="group" ? "Check the workspace and command locally." : wsCheck.error,
        });
        return;
      }
      const prevCid = scope.activeConversationId;
      await this.#stopPostTurnEvolveWatchersForScope(scopeKey);
      this.state.clearScopeActiveSession(scopeKey);
      this.state.clearScopeActiveEvolve(scopeKey);
      this.state.clearArmed(scopeKey);
      const prompt = buildFreshSessionPrompt(parsed.text, {
        autoSwarmPrefix: this.config.autoSwarmPrefix,
      });
      await this.#launchTurn({
        scopeKey,
        event,
        prompt,
        displayTitle: summarizeDisplayTitle(parsed.text, { fallback: basename(wsCheck.path) }),
        conversationId: "",
        previousConversationIdToStop: prevCid,
        cwd: wsCheck.path,
        stopEpoch,
      });
      return;
    }

    if (scope.activeConversationId) {
      const session = this.state.getSession(scope.activeConversationId);
      let targetCwd = scope.activeCwd || session?.cwd || this.config.defaultCwd;
      let evolveContext = null;
      const candidateRunId = session?.evolveRunId || "";
      if (candidateRunId && this.#isEvolveRunVisibleToScope(candidateRunId, scopeKey, event,targetCwd)) {
        const evoRec = this.state.getEvolveRun(candidateRunId,targetCwd);
        if (!(evoRec?.stoppedByUser && !evoRec?.pendingInit)) {
          const pinnedRepo = evoRec?.repo || targetCwd;
          targetCwd = pinnedRepo;
          evolveContext = {
            runId: candidateRunId,
            mode: session.evolveMode || evoRec?.mode || scope.activeEvolveMode || "evolve",
            repo: pinnedRepo,
          };
        }
      }
      await this.#launchTurn({
        scopeKey,
        event,
        prompt: parsed.text,
        displayTitle: session?.title || summarizeDisplayTitle(parsed.text, { fallback: event.chat_type==="group"?"workspace":basename(targetCwd) }),
        conversationId: scope.activeConversationId,
        cwd: targetCwd,
        stopEpoch,
        evolveContext,
      });
      return;
    }

    await this.#sendNoticeSafe(event.chat_id, {
      title: "🐝 Start or Resume a Swarm",
      template: "indigo",
      body: "No active session in this chat yet.\n- Send `/new <your task>` to launch a fresh `/all-in-1-swarm` session\n- Send `/resume` to pick an existing conversation\n- Send `/help` for all commands",
    });
  }

  #isEvolveRunVisibleToScope(runId, scopeKey, event,repo="") {
    if (!runId) return false;
    const scope = this.state.getScope(scopeKey, this.config.defaultCwd);
    repo ||= (scope.activeEvolveRunId===runId && scope.activeEvolveRepo) || scope.activeCwd || this.config.defaultCwd;
    const pendingRes = this.pendingEvolveReservations.get(this.state.evolveRunKey(runId,repo));
    if (pendingRes && pendingRes.scopeKey !== scopeKey) {
      return false;
    }
    const rec = this.state.getEvolveRun(runId,repo);
    if (!rec && this.state.hasUnboundEvolveOwner(runId)) return false;
    const ownerScopeKey = rec?.ownerScopeKey || "";
    const chatType = event?.chat_type || "p2p";
    if (chatType === "group") {
      return ownerScopeKey === scopeKey;
    }
    if (!ownerScopeKey) {
      // Fail closed if settled run ownership records were evicted under the cap!
      if (this.state.hasEvolveRunsOverflowed()) {
        return false;
      }
      return true;
    }
    return ownerScopeKey === scopeKey;
  }

  #buildActiveEvolveStopHint(scopeKey, event) {
    const scope = this.state.getScope(scopeKey, this.config.defaultCwd);
    const runId = scope.activeEvolveRunId;
    if (!runId || !this.#isEvolveRunVisibleToScope(runId, scopeKey, event)) return "";
    const rec = this.state.getEvolveRun(runId,scope.activeEvolveRepo);
    const repo = scope.activeEvolveRepo || rec?.repo || scope.activeCwd || this.config.defaultCwd;
    const res = readEvolveRunPublic(this.config.evolveStateDir, repo, runId);
    if (!res.ok || !res.snapshot) return "";
    const snap = res.snapshot;
    if (TERMINAL_EVOLVE_PHASES.has(snap.phase)) return "";
    const cmd = snap.mode === "optimize" ? "/all-in-1-swarm-optimize" : "/all-in-1-swarm-evolve";
    return (
      `Evolution run \`${runId}\` is still \`${snap.phase}\`.\n` +
      `Pause durably: \`${cmd} stop --run ${runId}\`\n` +
      `Continue later: \`${cmd} resume --run ${runId}\``
    );
  }

  #discoverVisibleEvolveRuns(scopeKey, event, repo) {
    const all = discoverEvolveRuns(this.config.evolveStateDir, repo);
    return all.filter((snap) => this.#isEvolveRunVisibleToScope(snap.runId, scopeKey, event,repo));
  }

  /**
   * Deliver ALL changed file paths in paginated post messages budgeted by exact double-encoded
   * Feishu JSON envelope bytes so no path is ever silently truncated. Throws AbortError if
   * aborted mid-pagination so callers never mark an incomplete preview as delivered.
   */
  async #sendEvolveOverflowPaths(chatId, runId, allFiles, { keyPrefix = "evp", signal = this.shutdownController.signal } = {}) {
    if (!Array.isArray(allFiles) || allFiles.length === 0) return;
    // Reserve room for the worst-case pagination header (`part 9999999/9999999`).
    const maxHeader = `**Changed Files (${allFiles.length}, part 9999999/9999999) for \`${runId}\`:**\n`;
    const pages = [];
    let current = [];

    const splitOversizedLine = (singleLine) => {
      if (measureFeishuPostEnvelopeBytes(`${maxHeader}${singleLine}`) <= OVERFLOW_POST_MAX_BYTES) {
        return [singleLine];
      }
      const chunks = [];
      const chars = Array.from(singleLine);
      let start = 0;
      while (start < chars.length) {
        let lo = 1;
        let hi = chars.length - start;
        let fit = 1;
        while (lo <= hi) {
          const mid = Math.floor((lo + hi) / 2);
          const slice = chars.slice(start, start + mid).join("");
          if (measureFeishuPostEnvelopeBytes(`${maxHeader}${slice}`) <= OVERFLOW_POST_MAX_BYTES) {
            fit = mid;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        chunks.push(chars.slice(start, start + fit).join(""));
        start += fit;
      }
      return chunks;
    };

    for (const filePath of allFiles) {
      const subLines = splitOversizedLine(`- \`${filePath}\``);
      for (const line of subLines) {
        const candidate =
          current.length > 0 ? `${maxHeader}${current.join("\n")}\n${line}` : `${maxHeader}${line}`;
        if (current.length > 0 && measureFeishuPostEnvelopeBytes(candidate) > OVERFLOW_POST_MAX_BYTES) {
          pages.push(current);
          current = [line];
        } else {
          current.push(line);
        }
      }
    }
    if (current.length > 0) {
      pages.push(current);
    }

    const totalPages = pages.length;
    for (let i = 0; i < totalPages; i += 1) {
      if (this.stopped || signal?.aborted) {
        throw Object.assign(new Error("Overflow path delivery aborted"), { name: "AbortError" });
      }
      const partLabel = totalPages > 1 ? `, part ${i + 1}/${totalPages}` : "";
      const header = `**Changed Files (${allFiles.length}${partLabel}) for \`${runId}\`:**\n`;
      const body = header + pages[i].join("\n");
      const idemKey = `${keyPrefix}_${i + 1}`.slice(0, 50);
      await this.lark.sendMarkdown({
        chatId,
        markdown: body,
        idempotencyKey: idemKey,
        signal,
      });
    }
  }

  async #sendEvolveStatusCard(chatId, snap, { idempotencyKey = "" } = {}) {
    if(snap.inspectOnly) return this.#sendNoticeSafe(chatId,{
      title:"Inspect-only",template:"orange",body:evolutionDetail(snap,"report")
    });
    if (TERMINAL_EVOLVE_PHASES.has(snap.phase)) {
      const { card, pathsTruncated, allFiles } = buildEvolveSummaryCardWithMeta(snap, {
        maxCardBytes: this.config.maxCardBytes,
      });
      await this.lark.sendCard({
        chatId,
        card,
        signal: this.shutdownController.signal,
        idempotencyKey: idempotencyKey || makeIdempotencyKey("evs"),
      });
      if (pathsTruncated && allFiles.length > 0) {
        await this.#sendEvolveOverflowPaths(chatId, snap.runId, allFiles, {
          keyPrefix: makeIdempotencyKey("evp").slice(0, 42),
        });
      }
      return;
    }
    if (snap.phase === "PAUSED_DEADLOCK" || snap.phase === "WAITING_VERIFIER") {
      const card = buildEvolveAlertCard(snap, {
        alertType: snap.phase,
        maxCardBytes: this.config.maxCardBytes,
      });
      await this.lark.sendCard({
        chatId,
        card,
        signal: this.shutdownController.signal,
        idempotencyKey: idempotencyKey || makeIdempotencyKey("eva"),
      });
      return;
    }
    if (snap.completedRounds > 0) {
      const card = buildEvolveRoundCard(snap, {
        missedCount: 1,
        maxCardBytes: this.config.maxCardBytes,
      });
      await this.lark.sendCard({
        chatId,
        card,
        signal: this.shutdownController.signal,
        idempotencyKey: idempotencyKey || makeIdempotencyKey("evr"),
      });
      return;
    }
    const card = buildEvolveStartCard(snap, { maxCardBytes: this.config.maxCardBytes });
    await this.lark.sendCard({
      chatId,
      card,
      signal: this.shutdownController.signal,
      idempotencyKey: idempotencyKey || makeIdempotencyKey("evb"),
    });
  }

  /**
   * Resolve a target run for evolve subcommands (`status`, `resume`, `stop`, `apply`).
   * Enforces cross-scope ownership and fails closed on ambiguity for mutating subcommands.
   */
  #resolveEvolveTarget(scopeKey, event, { requestedRunId, repo, allowFallbackDiscovery = false }) {
    const scope = this.state.getScope(scopeKey, this.config.defaultCwd);
    const effectiveRepo = repo || scope.activeEvolveRepo || scope.activeCwd || this.config.defaultCwd;

    const id=requestedRunId || scope.activeEvolveRunId;
    if (id) {
      const pinned=scope.activeEvolveRunId===id && scope.activeEvolveRepo && !repo;
      const result=(pinned ? readEvolveRunPublic : discoverRun)(this.config.evolveStateDir,effectiveRepo,id);
      const canonical=result.resolvedRepo || effectiveRepo;
      if (result.integrityError==="AMBIGUOUS_REPOSITORY")
        return {ok:false,reason:"ambiguous_repo",runId:id};
      if (!this.#isEvolveRunVisibleToScope(id,scopeKey,event,canonical))
        return {ok:false,reason:"not_accessible",runId:id};
      const record=this.state.getEvolveRun(id,canonical);
      return {ok:true,runId:id,repo:canonical,record,readRes:result};
    }

    const visible = this.#discoverVisibleEvolveRuns(scopeKey, event, effectiveRepo);
    if (visible.length === 0) {
      return { ok: false, reason: "not_found", runs: [], repo: effectiveRepo };
    }
    if (visible.length === 1 && allowFallbackDiscovery) {
      const only = visible[0];
      return {
        ok: true,
        runId: only.runId,
        repo: effectiveRepo,
        record: this.state.getEvolveRun(only.runId,effectiveRepo),
        readRes: { ok: true, pending: false, integrityError: null, snapshot: only },
      };
    }
    return {
      ok: false,
      reason: visible.length > 1 ? "ambiguous" : "explicit_required",
      runs: visible,
      repo: effectiveRepo,
    };
  }

  async #handleEvolve(
    scopeKey,
    event,
    parsed,
    stopEpoch,
    { cwdOverride = "", ingressAt = this.now(), ingressEventSeq = this.eventIngressCounter } = {}
  ) {
    const chatId = event.chat_id;
    const cmd = parsed.mode === "optimize" ? "/all-in-1-swarm-optimize" : "/all-in-1-swarm-evolve";

    if (parsed.error) {
      await this.#sendNoticeSafe(chatId, {
        title: "❌ Invalid Command Options",
        template: "red",
        body: event.chat_type==="group" ? "Check the workspace and command locally." : parsed.error,
      });
      return;
    }

    const scope = this.state.getScope(scopeKey, this.config.defaultCwd);
    const armed = this.state.isScopeArmed(scopeKey);
    const targetRepo =
      cwdOverride ||
      (parsed.subcommand === "start" && armed && scope.armedCwd) ||
      scope.activeCwd ||
      this.config.defaultCwd;

    if (parsed.subcommand === "help") {
      const activeLine =
        scope.activeEvolveRunId && this.#isEvolveRunVisibleToScope(scope.activeEvolveRunId, scopeKey, event)
          ? `\n**Active Run in this chat:** \`${scope.activeEvolveRunId}\` (${scope.activeEvolveMode || "evolve"})`
          : "";
      await this.#sendNoticeSafe(chatId, {
        title: `🧬 ${cmd}`,
        template: "indigo",
        body:
          `- \`${cmd} <goal>\` — Start batched interview → live round scores → best pick\n` +
          `- \`/all-in-1-swarm:${parsed.mode}:<N> <goal>\` / \`/all-in-1-swarm:${parsed.mode}:list-rolecast\` / \`edit-rolecast\` — Recall, inspect, or edit saved ${parsed.mode} Rolecasts\n` +
          `- \`${cmd} log|report|why|budget [--run ID]\` — Public evidence and costs\n` +
          `- \`${cmd} status [--run ID]\` — Instant score progression card\n` +
          `- \`${cmd} resume [--run ID] [clarification]\` — Resume or resolve deadlock\n` +
          `- \`${cmd} stop [--run ID]\` — Durably pause a run\n` +
          `- \`${cmd} apply [--run ID]\` — Review best pick digest & confirm apply` +
          activeLine,
        hint: event.chat_type==="group" ? "Start interviews by direct message to the bot." : "During an interview, reply directly in plain text. Active run ID is tracked automatically per chat.",
      });
      return;
    }

    // `status` is read-only and non-blocking (works even while a turn is running!).
    if (["status","log","report","why","budget"].includes(parsed.subcommand)) {
      const resolved = this.#resolveEvolveTarget(scopeKey, event, {
        requestedRunId: parsed.runId,
        repo: cwdOverride || "",
        allowFallbackDiscovery: true,
      });
      if (!resolved.ok) {
        if (resolved.reason==="ambiguous_repo") {
          await this.#sendNoticeSafe(chatId,{title:"Multiple repositories match",template:"orange",
            body:"Select the exact workspace with /cwd, then retry the command."});
          return;
        }
        if (resolved.reason === "not_accessible") {
          await this.#sendNoticeSafe(chatId, {
            title: "🚫 Run Not Accessible",
            template: "red",
            body: `Run \`${resolved.runId}\` belongs to a different chat scope.`,
          });
          return;
        }
        if (resolved.reason === "ambiguous") {
          const card = buildEvolveRunPickerCard(event.chat_type==="group" ? resolved.runs.map(s=>groupSnapshot(s)) : resolved.runs, {
            mode: parsed.mode,
            action: parsed.subcommand, tail:parsed.tail,
            maxCardBytes: this.config.maxCardBytes,
          });
          await this.lark.sendCard({ chatId, card, signal: this.shutdownController.signal });
          return;
        }
        await this.#sendNoticeSafe(chatId, {
          title: "ℹ️ No Evolution Run Found",
          template: "grey",
          body: `No active or completed evolution run found in \`${event.chat_type==="group"?"workspace":basename(targetRepo)}\`.\nStart one with \`${cmd} <your goal>\`.`,
        });
        return;
      }

      if (resolved.readRes.pending) {
        if (resolved.record?.pendingInit) {
          await this.#sendNoticeSafe(chatId, {
            title: "🧬 Interview In Progress",
            template: "wathet",
            body: event.chat_type==="group" ? "Start a new interview in a direct message to the bot." : `Run \`${resolved.runId}\` is reserved and awaiting interview completion / \`init\`.\nReply in plain text to answer any pending interview questions.`,
          });
        } else {
          await this.#sendNoticeSafe(chatId, {
            title: "ℹ️ No Evolution Run Found",
            template: "grey",
            body: `Run \`${resolved.runId}\` was not found in \`${event.chat_type==="group"?"workspace":basename(targetRepo)}\`.\nStart a new run with \`${cmd} <your goal>\`.`,
          });
        }
        return;
      }
      if (!resolved.readRes.ok || !resolved.readRes.snapshot) {
        await this.#sendNoticeSafe(chatId, {
          title: "⚠️ Run State Unavailable",
          template: "orange",
          body: event.chat_type==="group" ? "Check the workspace and command locally." : resolved.readRes.integrityError || `Could not read public state for \`${resolved.runId}\`.`,
        });
        return;
      }
      const minRev = this.state.getEvolveMinRev(scopeKey, resolved.runId, resolved.repo);
      if (minRev >= 0 && resolved.readRes.snapshot.rev < minRev) {
        await this.#sendNoticeSafe(chatId, {
          title: "⚠️ Run State Integrity Warning",
          template: "orange",
          body: `Detected a state revision rollback for \`${resolved.runId}\`. Refusing to display unverified state.`,
        });
        return;
      }
      if (resolved.readRes.snapshot.rev > minRev) {
        this.state.updateEvolveWatermark(scopeKey, resolved.runId, {
          lastRev: resolved.readRes.snapshot.rev,
        }, resolved.repo);
      }
      if (parsed.subcommand !== "status") {
        const snapshot=resolved.readRes.snapshot;
        const mode=snapshot.mode==="optimize" ? "optimize" : "evolve";
        await this.#sendNoticeSafe(chatId,{
          title:"/all-in-1-swarm-"+mode+" "+parsed.subcommand+" · "+resolved.runId,template:"indigo",
          body:evolutionDetail(event.chat_type==="group" ? groupSnapshot(snapshot) : snapshot,parsed.subcommand,parsed.tail)});
        return;
      }
      await this.#sendEvolveStatusCard(chatId, event.chat_type==="group"?groupSnapshot(resolved.readRes.snapshot):resolved.readRes.snapshot);
      return;
    }

    // Mutating subcommands (`stop`, `resume`, `apply`, `start`) check busy state first.
    if (this.activeRuns.has(scopeKey)) {
      if (parsed.subcommand === "stop") {
        await this.#sendNoticeSafe(chatId, {
          title: "⚠️ Active Turn Running",
          template: "orange",
          body:
            `A turn is currently running in this chat. Send standalone \`/stop\` first to abort the active turn immediately, ` +
            `then send \`${cmd} stop${parsed.runId ? ` --run ${parsed.runId}` : ""}\` to pause the durable engine run.`,
        });
        return;
      }
      await this.#sendNoticeSafe(chatId, {
        title: "⏳ Session Busy",
        template: "orange",
        body: "A turn is currently running in this chat. Wait for completion or send `/stop` first.",
      });
      return;
    }

    if ((this.scopeStopEpoch.get(scopeKey) || 0) !== stopEpoch) {
      return;
    }

    if (parsed.subcommand === "stop" || parsed.subcommand === "resume" || parsed.subcommand === "apply") {
      const resolved = this.#resolveEvolveTarget(scopeKey, event, {
        requestedRunId: parsed.runId,
        repo: cwdOverride || "",
        allowFallbackDiscovery: false,
      });
      if (!resolved.ok) {
        if (resolved.reason==="ambiguous_repo") {
          await this.#sendNoticeSafe(chatId,{title:"Multiple repositories match",template:"orange",
            body:"Select the exact workspace with /cwd, then retry the command."});
          return;
        }
        if (resolved.reason === "not_accessible") {
          await this.#sendNoticeSafe(chatId, {
            title: "🚫 Run Not Accessible",
            template: "red",
            body: `Run \`${resolved.runId}\` belongs to a different chat scope.`,
          });
          return;
        }
        if (resolved.runs?.length > 0) {
          const card = buildEvolveRunPickerCard(event.chat_type==="group" ? resolved.runs.map(s=>groupSnapshot(s)) : resolved.runs, {
            mode: parsed.mode,
            action: parsed.subcommand, tail:parsed.tail,
            maxCardBytes: this.config.maxCardBytes,
          });
          await this.lark.sendCard({ chatId, card, signal: this.shutdownController.signal });
          return;
        }
        await this.#sendNoticeSafe(chatId, {
          title: "ℹ️ Run ID Required",
          template: "orange",
          body: `No active run is tracked in this chat. Specify \`${cmd} ${parsed.subcommand} --run <id>\`.`,
        });
        return;
      }

      if (resolved.readRes.pending) {
        if (parsed.subcommand === "stop" && resolved.record?.pendingInit) {
          this.state.registerEvolveRun(resolved.runId, {
            repo: resolved.repo,
            pendingInit: false,
            stoppedByUser: true,
            status: "stopped",
          });
          if (scope.activeEvolveRunId === resolved.runId) {
            this.state.clearScopeActiveEvolve(scopeKey);
          }
          const recCid = resolved.record.conversationId || "";
          if (recCid) {
            const sess = this.state.getSession(recCid);
            if (sess && sess.evolveRunId === resolved.runId) {
              this.state.upsertSession(recCid, { evolveRunId: "", evolveMode: "" });
            }
            if (scope.activeConversationId === recCid) {
              this.state.clearScopeActiveSession(scopeKey);
            }
          }
          await this.#sendNoticeSafe(chatId, {
            title: "🛑 Cancelled Pending Interview",
            template: "grey",
            body: `Cancelled uninitialized run \`${resolved.runId}\` before \`init\`.`,
          });
          return;
        }
        await this.#sendNoticeSafe(chatId, {
          title: "ℹ️ Evolution Run Not Found",
          template: "orange",
          body: `Run \`${resolved.runId}\` does not exist on disk yet. Start or initialize it before running \`${parsed.subcommand}\`.`,
        });
        return;
      }
      if (!resolved.readRes.ok || !resolved.readRes.snapshot) {
        await this.#sendNoticeSafe(chatId, {
          title: "⚠️ Run State Unavailable",
          template: "orange",
          body: event.chat_type==="group" ? "Check the workspace and command locally." : resolved.readRes.integrityError || `Could not validate public state for \`${resolved.runId}\`.`,
        });
        return;
      }

      const snap = resolved.readRes.snapshot;
      if(snap.inspectOnly) return this.#sendNoticeSafe(chatId,{title:"Inspect-only",template:"orange",body:snap.warning});
      const minRev = this.state.getEvolveMinRev(scopeKey, resolved.runId, resolved.repo);
      if (minRev >= 0 && snap.rev < minRev) {
        await this.#sendNoticeSafe(chatId, {
          title: "⚠️ Run State Integrity Warning",
          template: "orange",
          body: `Detected a state revision rollback for \`${resolved.runId}\`. Refusing to run \`${parsed.subcommand}\` on unverified state.`,
        });
        return;
      }
      if (snap.mode !== parsed.mode) {
        const rightCmd = snap.mode === "optimize" ? "/all-in-1-swarm-optimize" : "/all-in-1-swarm-evolve";
        await this.#sendNoticeSafe(chatId, {
          title: "⚠️ Mode Mismatch",
          template: "orange",
          body: `Run \`${resolved.runId}\` uses mode \`${snap.mode}\`. Use:\n\`${rightCmd} ${parsed.subcommand} --run ${resolved.runId}\``,
        });
        return;
      }

      // Guard against silent interrupted-apply completion on `resume`.
      if (parsed.subcommand === "resume" && snap.phase === "RELEASE_READY" && snap.hasPendingApplyJournal) {
        await this.#sendNoticeSafe(chatId, {
          title: "⚠️ Interrupted Apply Recovery Required",
          template: "orange",
          body:
            `Run \`${resolved.runId}\` has a pending apply journal in \`RELEASE_READY\`.\n` +
            `To prevent silent repository modification, confirm apply explicitly with:\n` +
            `\`${cmd} apply --run ${resolved.runId}\``,
        });
        return;
      }

      if (parsed.subcommand === "apply") {
        if (snap.phase === "APPLIED") {
          // Persist monotonic lastRev floor and applied status BEFORE network delivery so a
          // card send failure/timeout cannot leave lastRev stale against a rollback to RELEASE_READY.
          this.state.updateEvolveWatermark(scopeKey, resolved.runId, {
            lastRev: snap.rev,
          }, resolved.repo);
          this.state.updateExistingEvolveRun(resolved.runId, {
            repo: resolved.repo,
            mode: snap.mode,
            pendingInit: false,
            status: "applied",
            lastRev: snap.rev,
          });
          await this.#sendEvolveStatusCard(chatId, event.chat_type==="group" ? groupSnapshot(snap) : snap);
          this.state.updateEvolveWatermark(scopeKey, resolved.runId, {
            lastPhaseNotified: "APPLIED",
            lastRev: snap.rev,
          }, resolved.repo);
          return;
        }
        if (snap.phase !== "RELEASE_READY") {
          await this.#sendNoticeSafe(chatId, {
            title: "⚠️ Run Not Release Ready",
            template: "orange",
            body: `Run \`${resolved.runId}\` is currently in phase \`${snap.phase}\` and cannot be applied yet.`,
          });
          return;
        }
        if (snap.phase === "RELEASE_READY" && (!snap.finalist?.manifestVerified || !snap.finalist?.contentSha256)) {
          await this.#sendNoticeSafe(chatId, {
            title: "🚫 Bundle Verification Failed",
            template: "red",
            body: `Finalist bundle for \`${resolved.runId}\` failed manifest integrity verification. Refusing to invoke \`apply\`.`,
          });
          return;
        }
        // Preview-first gate: require that THIS exact verified content_sha256 (+ full path list)
        // has already been delivered in Feishu BEFORE this `apply` message arrived!
        if (snap.phase === "RELEASE_READY") {
          const wm = this.state.getEvolveWatermark(scopeKey, resolved.runId, resolved.repo);
          const previewKey = `${scopeKey}:${this.state.evolveRunKey(resolved.runId,resolved.repo)}`;
          const previewEventSeq = this.verifiedPreviewEventSeq.get(previewKey) || 0;
          const alreadyPreviewed =
            (event.chat_type!=="group" || previewEventSeq>0) &&
            wm?.lastVerifiedPreviewBundle === snap.finalist.contentSha256 &&
            (wm?.lastVerifiedPreviewBundleAt || 0) > 0;
          if (!alreadyPreviewed) {
            await this.#sendEvolveStatusCard(chatId, event.chat_type==="group" ? groupSnapshot(snap,true) : snap);
            this.verifiedPreviewEventSeq.set(previewKey, this.#currentIngressHead());
            this.state.updateEvolveWatermark(scopeKey, resolved.runId, {
              lastPhaseNotified: "RELEASE_READY",
              lastVerifiedPreviewBundle: snap.finalist.contentSha256,
              lastVerifiedPreviewBundleAt: this.now(),
              lastRev: snap.rev,
            }, resolved.repo);
            return;
          }
          const sentBeforePreview =
            previewEventSeq > 0
              ? ingressEventSeq <= previewEventSeq
              : ingressAt <= wm.lastVerifiedPreviewBundleAt;
          if (sentBeforePreview) {
            await this.#sendNoticeSafe(chatId, {
              title: "⚠️ Review Preview First",
              template: "orange",
              body:
                `This \`apply\` message was sent before the Best Pick preview card finished delivering.\n` +
                `Review the digest and changed paths above, then send:\n\`${cmd} apply --run ${resolved.runId}\``,
            });
            return;
          }
        }
      }

      const wsCheck = revalidateWorkspaceForSpawn(resolved.repo, this.config);
      if (!wsCheck.ok) {
        await this.#sendNoticeSafe(chatId, {
          title: "🚫 Workspace Validation Failed",
          template: "red",
          body: event.chat_type==="group" ? "Check the workspace and command locally." : wsCheck.error,
        });
        return;
      }

      const runMode = snap.mode;
      const needsProtectedSlot = !resolved.record || parsed.subcommand === "resume";
      if (
        needsProtectedSlot &&
        !this.state.canAcceptNewEvolveRun(resolved.runId, {
          repo: wsCheck.path, reservedCount: this.pendingEvolveReservations.size,
        })
      ) {
        await this.#sendNoticeSafe(chatId, {
          title: "⚠️ Active Run Capacity Reached",
          template: "orange",
          body: "The bridge has reached its 500-run active/pending capacity. Stop or finish an existing run before resuming or claiming another run.",
        });
        return;
      }

      const nextStatus =
        parsed.subcommand === "resume"
          ? "active"
          : TERMINAL_EVOLVE_PHASES.has(snap.phase)
            ? snap.phase.toLowerCase()
            : "active";

      // Hold in-flight reservation in memory until preSpawnCheck passes (zero premature StateStore
      // mutation or eviction if cancelled during watcher teardown or dashboard open!).
      const reservationKey=this.state.evolveRunKey(resolved.runId,wsCheck.path);
      this.pendingEvolveReservations.set(reservationKey, {
        scopeKey,
        repo: wsCheck.path,
        mode: runMode,
      });
      const releaseMutationReservation = () => {
        this.pendingEvolveReservations.delete(reservationKey);
      };
      const commitMutationReservation = () => {
        this.pendingEvolveReservations.delete(reservationKey);
        // Re-verify durable public state & monotonic lastRev floor right before spawning!
        const fresh = readEvolveRunPublic(this.config.evolveStateDir, wsCheck.path, resolved.runId);
        if (!fresh.ok || !fresh.snapshot || fresh.snapshot.runKey!==snap.runKey ||
            fresh.snapshot.contractHash!==snap.contractHash ||
            !this.#isEvolveRunVisibleToScope(resolved.runId,scopeKey,event,wsCheck.path)) {
          throw new Error(fresh.integrityError || `Run state unavailable for ${resolved.runId}.`);
        }
        const liveMinRev = this.state.getEvolveMinRev(scopeKey, resolved.runId, resolved.repo);
        if (liveMinRev >= 0 && fresh.snapshot.rev < liveMinRev) {
          throw new Error(`State revision rollback detected for ${resolved.runId}.`);
        }
        if (parsed.subcommand === "apply") {
          const liveWm = this.state.getEvolveWatermark(scopeKey, resolved.runId, resolved.repo);
          const previewKey = `${scopeKey}:${this.state.evolveRunKey(resolved.runId,resolved.repo)}`;
          const livePreviewEventSeq = this.verifiedPreviewEventSeq.get(previewKey) || 0;
          const liveSentBeforePreview =
            livePreviewEventSeq > 0
              ? ingressEventSeq <= livePreviewEventSeq
              : ingressAt <= (liveWm?.lastVerifiedPreviewBundleAt || 0);
          if (
            fresh.snapshot.phase !== "RELEASE_READY" ||
            !fresh.snapshot.finalist?.manifestVerified ||
            fresh.snapshot.finalist.contentSha256 !== snap.finalist?.contentSha256 ||
            liveWm?.lastVerifiedPreviewBundle !== fresh.snapshot.finalist.contentSha256 ||
            (liveWm?.lastVerifiedPreviewBundleAt || 0) <= 0 ||
            liveSentBeforePreview
          ) {
            throw new Error(`Verified RELEASE_READY bundle changed or is no longer previewed for ${resolved.runId}.`);
          }
        }
        this.state.commitEvolveReservationAtomic(
          scopeKey,
          resolved.runId,
          {
            mode: runMode,
            ownerScopeKey: resolved.record?.ownerScopeKey || scopeKey,
            ownerOpenId: resolved.record?.ownerOpenId || event.sender_id,
            ownerChatType: resolved.record?.ownerChatType || event.chat_type || "p2p",
            repo: wsCheck.path,
            pendingInit: false,
            status: nextStatus,
            stoppedByUser: parsed.subcommand === "stop",
          },
          { clearSession: false, checkCapacity: needsProtectedSlot }
        );
      };

      try {
        if (parsed.subcommand === "stop") {
          await this.#stopPostTurnEvolveWatcher(resolved.runId, resolved.repo);
        }

        const promptParts = [`${cmd} ${parsed.subcommand} --run ${resolved.runId}`];
        if (parsed.args) promptParts.push(parsed.args);
        if (parsed.subcommand === "resume") {
          promptParts.push(
            `\n\n[Feishu guard: pass "noApplyRecovery": true in the JSON input to all-in-1-swarm-evolve resume so interrupted applies require explicit apply.]`
          );
        } else if (parsed.subcommand === "apply" && snap.finalist?.contentSha256) {
          promptParts.push(
            `\n\n[Feishu guard: the user already reviewed the Best Pick card (content_sha256 ${snap.finalist.contentSha256} and changed paths) and explicitly confirmed apply via this command. Recheck RELEASE_READY for this exact bundle and invoke all-in-1-swarm-evolve apply in this turn.]`
          );
        }
        const prompt = promptParts.join(" ");

        // Continue existing conversation if it belongs to this scope and matches this run.
        let reuseCid = "";
        const recCid = resolved.record?.conversationId || "";
        if (recCid) {
          const sess = this.state.getSession(recCid);
          if (!sess?.ownerScopeKey || sess.ownerScopeKey === scopeKey) {
            reuseCid = recCid;
          }
        }

        await this.#launchTurn({
          scopeKey,
          event,
          prompt,
          displayTitle: `${cmd} ${parsed.subcommand} (${resolved.runId.slice(0, 12)})`,
          conversationId: reuseCid,
          cwd: wsCheck.path,
          stopEpoch,
          evolveContext: {
            runId: resolved.runId,
            mode: runMode,
            repo: wsCheck.path,
            isResume: parsed.subcommand === "resume",
            resumeStartRev: snap.rev,
            commitReservation: commitMutationReservation,
            onCancelledBeforeSpawn: releaseMutationReservation,
            approvedBundle:
              parsed.subcommand === "apply" && snap.finalist?.manifestVerified
                ? snap.finalist.contentSha256
                : "",
          },
        });
      } catch (err) {
        releaseMutationReservation();
        throw err;
      }
      return;
    }

    if(event.chat_type==="group") return this.#sendNoticeSafe(chatId,{
      title:"Private interview required",template:"wathet",
      body:"Send "+cmd+" and your goal in a direct message to the bot. Questions and answers stay in that chat."
    });
    // `start`: Pre-reserve runId, validate workspace, clear pickers/prior session, and launch!
    const wsCheck = revalidateWorkspaceForSpawn(targetRepo, this.config);
    if (!wsCheck.ok) {
      await this.#sendNoticeSafe(chatId, {
        title: "🚫 Workspace Validation Failed",
        template: "red",
        body: event.chat_type==="group" ? "Check the workspace and command locally." : wsCheck.error,
      });
      return;
    }

    const prefix = parsed.mode === "optimize" ? "opt" : "evo";
    const runId = parsed.runId || `${prefix}-${randomBytes(6).toString("hex")}`;
    if (
      !this.state.canAcceptNewEvolveRun(runId, {
        repo: wsCheck.path, reservedCount: this.pendingEvolveReservations.size,
      })
    ) {
      await this.#sendNoticeSafe(chatId, {
        title: "⚠️ Active Run Capacity Reached",
        template: "orange",
        body: "The bridge has reached its 500-run active/pending capacity. Stop or finish an existing run before starting a new one.",
      });
      return;
    }
    const reservationKey=this.state.evolveRunKey(runId,wsCheck.path);
    const existingRec = this.state.getEvolveRun(runId,wsCheck.path);
    const inFlightRes = this.pendingEvolveReservations.get(reservationKey);
    if (
      (existingRec && existingRec.ownerScopeKey && existingRec.ownerScopeKey !== scopeKey) ||
      (inFlightRes && inFlightRes.scopeKey !== scopeKey)
    ) {
      await this.#sendNoticeSafe(chatId, {
        title: "🚫 Run ID Already In Use",
        template: "red",
        body: `Run ID \`${runId}\` is already owned by another chat scope.`,
      });
      return;
    }
    const existingDisk = readEvolveRunPublic(this.config.evolveStateDir, wsCheck.path, runId);
    if (existingDisk.ok || existingDisk.integrityError) {
      await this.#sendNoticeSafe(chatId, {
        title: "⚠️ Run ID Already Exists",
        template: "orange",
        body: existingDisk.ok
          ? `Run \`${runId}\` already exists on disk. Use \`${cmd} resume --run ${runId}\` or omit \`--run\` for a new run.`
          : `Run ID \`${runId}\` conflicts with an unreadable or invalid directory on disk. Choose another \`--run\` ID.`,
      });
      return;
    }

    const prevCid = scope.activeConversationId;
    // Hold in-flight reservation in memory BEFORE any await (blocks concurrent same-ID starts across
    // scopes with ZERO StateStore mutation or eviction until launch commits after dashboard open!).
    this.pendingEvolveReservations.set(reservationKey, { scopeKey, repo: wsCheck.path, mode: parsed.mode });

    const commitReservation = () => {
      this.pendingEvolveReservations.delete(reservationKey);
      this.state.commitEvolveReservationAtomic(scopeKey, runId, {
        mode: parsed.mode,
        ownerScopeKey: scopeKey,
        ownerOpenId: event.sender_id,
        ownerChatType: event.chat_type || "p2p",
        repo: wsCheck.path,
        conversationId: "",
        status: "active",
        pendingInit: true,
        stoppedByUser: false,
      });
    };
    const releaseReservation = () => {
      this.pendingEvolveReservations.delete(reservationKey);
    };

    try {
      await this.#stopPostTurnEvolveWatchersForScope(scopeKey);
      if (this.stopped || (this.scopeStopEpoch.get(scopeKey) || 0) !== stopEpoch) {
        releaseReservation();
        return;
      }

      const rolecastFlag = parsed.rolecast ? ` --rolecast ${parsed.rolecast}` : "";
      const rolecastNote = parsed.rolecast
        ? ` Load saved Rolecast \`${parsed.rolecast}\` via \`all-in-1-swarm rolecast get ${parsed.rolecast} --scope ${parsed.mode} --json\`, record usage with \`all-in-1-swarm rolecast use\`, and still run fresh live preflight.`
        : "";
      const prompt =
        `${cmd}${rolecastFlag} ${parsed.args}\n\n` +
        `[Feishu mobile session: use batched numbered interview questions with proposed defaults.${rolecastNote} ` +
        `When ready to initialize, pass --run ${runId} to all-in-1-swarm-evolve init.]`;

      await this.#launchTurn({
        scopeKey,
        event,
        prompt,
        displayTitle: summarizeDisplayTitle(parsed.args, {
          prefix: parsed.mode === "optimize" ? "Optimize" : "Evolve",
          fallback: basename(wsCheck.path),
        }),
        conversationId: "",
        previousConversationIdToStop: prevCid,
        cwd: wsCheck.path,
        stopEpoch,
        evolveContext: {
          runId,
          mode: parsed.mode,
          repo: wsCheck.path,
          commitReservation,
          onCancelledBeforeSpawn: releaseReservation,
        },
      });
    } catch (err) {
      releaseReservation();
      throw err;
    }
  }

  async #launchTurn({
    scopeKey,
    event,
    prompt,
    displayTitle,
    conversationId,
    previousConversationIdToStop = "",
    cwd,
    stopEpoch = null,
    evolveContext = null,
  }) {
    if (this.stopped) {
      evolveContext?.onCancelledBeforeSpawn?.();
      return;
    }
    if (stopEpoch !== null && (this.scopeStopEpoch.get(scopeKey) || 0) !== stopEpoch) {
      evolveContext?.onCancelledBeforeSpawn?.();
      return;
    }

    // Synchronous single-flight checks BEFORE any await!
    if (this.activeRuns.has(scopeKey)) {
      evolveContext?.onCancelledBeforeSpawn?.();
      await this.#sendNoticeSafe(event.chat_id, {
        title: "⏳ Session Busy",
        template: "orange",
        body: "A Swarm turn is already running in this session.",
      });
      return;
    }

    if (conversationId) {
      const existingOwner = this.activeConversations.get(conversationId);
      if (existingOwner && existingOwner !== scopeKey) {
        evolveContext?.onCancelledBeforeSpawn?.();
        await this.#sendNoticeSafe(event.chat_id, {
          title: "⏳ Session Active Elsewhere",
          template: "orange",
          body: `Session \`${conversationId.slice(0, 8)}\` is already running in another chat or thread.`,
        });
        return;
      }
      const persistedSess = this.state.getSession(conversationId);
      if (persistedSess?.ownerScopeKey && persistedSess.ownerScopeKey !== scopeKey) {
        evolveContext?.onCancelledBeforeSpawn?.();
        await this.#sendNoticeSafe(event.chat_id, {
          title: "🚫 Session Not Accessible",
          template: "red",
          body: `Session \`${conversationId.slice(0, 8)}\` belongs to a different chat scope.`,
        });
        return;
      }
    }

    const wsCheck = revalidateWorkspaceForSpawn(cwd, this.config);
    if (!wsCheck.ok) {
      evolveContext?.onCancelledBeforeSpawn?.();
      await this.#sendNoticeSafe(event.chat_id, {
        title: "🚫 Workspace Validation Failed",
        template: "red",
        body: event.chat_type==="group" ? "Check the workspace and command locally." : wsCheck.error,
      });
      return;
    }
    const safeCwd = wsCheck.path;

    const runId = randomUUID();
    const abortController = new AbortController();
    const startedAt = this.now();
    const chatId = event.chat_id;
    const chatType = event.chat_type || "p2p";
    const streamMode =
      chatType === "group" ? this.config.groupStreamBriefs : this.config.streamBriefs;

    const dashboard = new DashboardCardController({
      larkClient: this.lark,
      signal: abortController.signal,
      chatId,
      intervalMs: this.config.cardPatchIntervalMs,
      onRotateCard: (newMsgId, createdAt) => {
        if (run.conversationId) {
          this.state.upsertSession(run.conversationId, {
            dashboardMessageId: newMsgId,
            dashboardCreatedAt: createdAt,
          });
        }
      },
      onLog: (level, msg) => this.logger(level, msg),
    });

    const activityTracker =
      this.config.streamSteps !== false
        ? new TurnActivityTracker({
            agyHome: this.config.agyHome,
            conversationId: conversationId || "",
            cwd: safeCwd,
            now: this.now,
          })
        : null;

    const run = {
      runId,
      scopeKey,
      chatId,
      chatType,
      senderId: event.sender_id,
      triggerMessageId: event.message_id,
      conversationId: conversationId || "",
      lockedConversationId: conversationId || "",
      cwd: safeCwd,
      title: displayTitle || "all-in-1-swarm",
      startedAt,
      abortController,
      stoppedByUser: false,
      queuedPrompt: null,
      permissionPrompt: "",
      snapshot: { title: "", goal: null, members: {}, plan: null, lastSeq: 0 },
      latestEntry: null,
      boardPostsInTurn: 0,
      watcher: null,
      activityTracker,
      evolveContext: evolveContext || null,
      evolveWatcher: null,
      evolveSnapshot: null,
      allowEvolveFinishDelivery: false,
      dashboard,
      completionPromise: null,
      refreshDashboard: null,
    };

    const isCurrentRun = () => this.activeRuns.get(scopeKey)?.runId === runId;

    const renderDashboard = (status = "running", note = "", { isFinal = false } = {}) => {
      const activity = activityTracker
        ? activityTracker.getSnapshot({
            status: isFinal ? "done" : status,
            nowMs: this.now(),
          })
        : null;
      if (activity && isFinal) {
        activity.expanded = false;
      }
      return buildDashboardCard({group:run.chatType==="group",
        status,
        title: run.snapshot.title || run.title,
        goal: run.snapshot.goal,
        conversationId: run.conversationId,
        cwd: run.cwd,
        elapsedSec: Math.floor((this.now() - run.startedAt) / 1000),
        nowMs: this.now(),
        members: run.snapshot.members,
        latestEntry: run.latestEntry,
        evolve: run.chatType==="group" && run.evolveSnapshot ? groupSnapshot(run.evolveSnapshot) : run.evolveSnapshot,
        activity,
        queuedCount: run.queuedPrompt ? 1 : 0,
        permissionPrompt: status === "running" || status === "blocked" ? run.permissionPrompt : "",
        note,
        maxCardBytes: this.config.maxCardBytes,
      });
    };

    run.refreshDashboard = (note = "") => {
      if (!isCurrentRun()) return;
      const st = run.permissionPrompt ? "blocked" : "running";
      dashboard.schedulePatch(renderDashboard(st, note));
    };

    const isFreshSession = !conversationId;
    const attachWatcher = (cid) => {
      if (!cid || run.watcher || !isCurrentRun() || run.stoppedByUser || abortController.signal.aborted) {
        return;
      }
      const existingSession = this.state.getSession(cid);
      if (existingSession?.ownerScopeKey && existingSession.ownerScopeKey !== scopeKey) {
        this.logger("warn", `Refusing to attach session ${cid.slice(0, 8)} owned by another scope.`);
        return;
      }
      run.conversationId = cid;
      if (!run.lockedConversationId) {
        run.lockedConversationId = cid;
        this.activeConversations.set(cid, scopeKey);
      }
      const initialWatermark = existingSession?.boardWatermark || null;
      this.state.attachSessionAtomic(scopeKey, cid, safeCwd, {
        title: existingSession?.title || run.title,
        ownerScopeKey: isFreshSession ? scopeKey : existingSession?.ownerScopeKey || scopeKey,
        ownerOpenId: isFreshSession ? event.sender_id : existingSession?.ownerOpenId || event.sender_id,
        ownerChatType: isFreshSession ? chatType : existingSession?.ownerChatType || chatType,
        status: "running",
        dashboardMessageId: dashboard.messageId,
        dashboardCreatedAt: dashboard.createdAt,
        ...(run.evolveContext
          ? {
              evolveRunId: run.evolveContext.runId,
              evolveMode: run.evolveContext.mode,
            }
          : {}),
      });
      if (run.evolveContext?.runId) {
        this.state.updateExistingEvolveRun(run.evolveContext.runId, {
          repo: run.evolveContext.repo || run.cwd,
          conversationId: cid,
        });
      }

      const watcher = new SwarmWatcher({
        agyHome: this.config.agyHome,
        conversationId: cid,
        initialWatermark,
        pollIntervalMs: this.config.boardPollIntervalMs,
        onSnapshot: (snap) => {
          if (!isCurrentRun() || run.stoppedByUser || abortController.signal.aborted) return;
          run.snapshot = snap;
          if (snap.title) {
            run.title = snap.title;
            this.state.upsertSession(cid, { title: snap.title });
          }
          run.refreshDashboard();
        },
        onEntry: async (entry, snap) => {
          if (!isCurrentRun() || run.stoppedByUser || abortController.signal.aborted) return;
          run.latestEntry = entry;
          run.boardPostsInTurn += 1;
          run.snapshot = snap;
          run.refreshDashboard();

          if (!shouldEmitWorkerCard(entry, streamMode)) return;
          await this.#sendWorkerBoardCard(run, entry);
        },
        onWatermark: (wm) => {
          if (!isCurrentRun() || run.stoppedByUser || abortController.signal.aborted) return;
          this.state.updateBoardWatermark(cid, wm);
        },
        onError: (err) => {
          this.logger("warn", `Swarm watcher error (${cid.slice(0, 8)}): ${err.message}`);
        },
      });
      run.watcher = watcher;
      watcher.start();
    };

    // Reserve BOTH scope and conversation locks synchronously BEFORE any await!
    this.activeRuns.set(scopeKey, run);
    if (conversationId) {
      this.activeConversations.set(conversationId, scopeKey);
    }

    const executeAndFinalize = async () => {
      let result = null;
      let runErr = null;
      let heartbeat = null;
      let reservationCommitted = false;

      try {
        if (previousConversationIdToStop) {
          await this.#stopPostTurnWatcher(previousConversationIdToStop);
        }
        if (conversationId) {
          await this.#stopPostTurnWatcher(conversationId);
        }
        if (run.evolveContext?.runId) {
          await this.#stopPostTurnEvolveWatcher(run.evolveContext.runId, run.evolveContext.repo || run.cwd);
        }

        // Send initial Live Dashboard Card first (bounded retries).
        try {
          await dashboard.open(renderDashboard("running"), {
            idempotencyKey: makeIdempotencyKey(`d_${runId.slice(0, 8)}`),
          });
        } catch (err) {
          this.logger("error", `Failed to send initial dashboard card: ${err.message}`);
        }

        const cancelledByStop =
          this.stopped ||
          run.stoppedByUser ||
          abortController.signal.aborted ||
          (stopEpoch !== null && (this.scopeStopEpoch.get(scopeKey) || 0) !== stopEpoch);

        if (cancelledByStop) {
          run.evolveContext?.onCancelledBeforeSpawn?.();
          result = {
            conversationId: run.conversationId,
            status: "STOPPED",
            aborted: true,
            response: "",
            durationSeconds: 0,
          };
        } else {
          // Revalidate workspace containment RIGHT BEFORE spawning `agy` against immutable startup roots!
          const preSpawnCheck = revalidateWorkspaceForSpawn(safeCwd, this.config);
          if (!preSpawnCheck.ok) {
            throw new Error(`Pre-spawn workspace validation failed: ${preSpawnCheck.error}`);
          }
          run.cwd = preSpawnCheck.path;

          // Commit deferred evolve reservation ONLY after dashboard opened, not cancelled, AND preSpawnCheck passed!
          run.evolveContext?.commitReservation?.();
          reservationCommitted = true;

          if (conversationId) {
            attachWatcher(conversationId);
          }

          if (run.evolveContext?.runId) {
            const evoRunId = run.evolveContext.runId;
            const evoRepo = run.evolveContext.repo || preSpawnCheck.path;
            const initialEvolveWm = this.state.getEvolveWatermark(scopeKey, evoRunId, evoRepo);
            const evolveWatcher = new EvolveWatcher({exact:true,
              evolveStateDir: this.config.evolveStateDir,
              repo: evoRepo,
              runId: evoRunId,
              initialWatermark: initialEvolveWm,
              pollIntervalMs: this.config.evolvePollIntervalMs,
              allowFinishDelivery: false,
              getMinRev: () => this.state.getEvolveMinRev(scopeKey, evoRunId, evoRepo),
              now: this.now,
              onSnapshot: (snap) => {
                if (!isCurrentRun() || run.stoppedByUser || abortController.signal.aborted) return;
                run.evolveSnapshot = snap;
                if (run.chatType!=="group" && snap.goal && !run.snapshot.title) {
                  const evoTitle = summarizeDisplayTitle(snap.goal, {
                    prefix: snap.mode === "optimize" ? "Optimize" : "Evolve",
                    fallback: snap.repoLabel || basename(evoRepo),
                  });
                  if (evoTitle && evoTitle !== run.title) {
                    run.title = evoTitle;
                    if (run.conversationId) {
                      this.state.upsertSession(run.conversationId, { title: evoTitle });
                    }
                  }
                }
                const keepActiveDuringResume =
                  run.evolveContext?.isResume &&
                  snap.phase === "STOPPED" &&
                  snap.rev <= (run.evolveContext.resumeStartRev ?? -1);
                this.state.updateExistingEvolveRun(evoRunId, {
                  repo: evoRepo,
                  mode: snap.mode,
                  pendingInit: snap.phase === "INITIALIZING",
                  status: keepActiveDuringResume
                    ? "active"
                    : snap.phase === "INITIALIZING"
                      ? "active"
                      : TERMINAL_EVOLVE_PHASES.has(snap.phase)
                        ? snap.phase.toLowerCase()
                        : "active",
                });
                run.refreshDashboard();
              },
              onMilestone: async (m, snap) => {
                if (!isCurrentRun() || run.stoppedByUser || abortController.signal.aborted) return;
                await this.#sendEvolveMilestoneCard(run, m, snap);
              },
              onWatermark: (wm) => {
                if (!isCurrentRun() || run.stoppedByUser || abortController.signal.aborted) return;
                this.state.updateEvolveWatermark(scopeKey, evoRunId, wm, evoRepo);
              },
              onError: (err) => {
                if (err?.name === "AbortError") return;
                this.logger("warn", `Evolve watcher error (${evoRunId.slice(0, 12)}): ${err.message}`);
              },
            });
            run.evolveWatcher = evolveWatcher;
            evolveWatcher.start();
          }

          heartbeat = setInterval(() => {
            if (isCurrentRun()) run.refreshDashboard();
          }, 15_000);
          heartbeat.unref?.();

          const effectiveModelCfg = this.#resolveScopeModel(
            this.state.getScope(scopeKey, this.config.defaultCwd)
          );
          result = await this.runAgyTurnImpl({
            agyBin: this.config.agyBin,
            prompt,
            conversationId,
            cwd: preSpawnCheck.path,
            mode: this.config.agyMode,
            dangerouslySkipPermissions: this.config.agyDangerouslySkipPermissions,
            model: effectiveModelCfg.model,
            effort: effectiveModelCfg.effort,
            printTimeout: this.config.agyPrintTimeout,
            maxPromptBytes: this.config.maxPromptBytes,
            signal: abortController.signal,
            env: {
              ...process.env,
              AGY_HOME: this.config.agyHome,
              EVOLVE_STATE_DIR: this.config.evolveStateDir,
              EVOLVE_FEISHU_NO_APPLY_RECOVERY: "1",
              ...(run.evolveContext?.approvedBundle
                ? {
                    EVOLVE_FEISHU_BLOCK_APPLY: "0",
                    EVOLVE_FEISHU_APPROVED_BUNDLE: run.evolveContext.approvedBundle,
                  }
                : {
                    EVOLVE_FEISHU_BLOCK_APPLY: "1",
                    EVOLVE_FEISHU_APPROVED_BUNDLE: "",
                  }),
            },
            onInit: ({ conversationId: initCid }) => {
              if (!isCurrentRun()) return;
              if (initCid) {
                activityTracker?.setConversationId(initCid);
                attachWatcher(initCid);
              }
              run.refreshDashboard();
            },
            onStepUpdate: (step, meta) => {
              if (!isCurrentRun()) return;
              let dirty = false;
              if (!meta?.isPermissionStep && run.permissionPrompt) {
                run.permissionPrompt = "";
                dirty = true;
              }
              if (activityTracker && !meta?.isPermissionStep) {
                if (activityTracker.ingestStep(step)) {
                  dirty = true;
                }
              }
              if (dirty) {
                run.refreshDashboard();
              }
            },
            onPermissionRequest: (step) => {
              if (!isCurrentRun()) return;
              run.permissionPrompt =
                step.text_delta ||
                step.message ||
                `Tool \`${step.step_type || step.tool_name || "permission"}\` requested approval. Adjust policy or send \`/stop\`.`;
              run.refreshDashboard();
            },
          });
        }
      } catch (err) {
        runErr = err;
      } finally {
        if (!reservationCommitted) {
          run.evolveContext?.onCancelledBeforeSpawn?.();
        }
        if (heartbeat) clearInterval(heartbeat);
        if (run.watcher) {
          const stoppedNow = run.stoppedByUser || abortController.signal.aborted || this.stopped;
          if (!stoppedNow) {
            await run.watcher.flush({ ignoreBackoff: true }).catch(() => {});
          }
          await run.watcher.stop({ abort: stoppedNow }).catch(() => {});
        }
        if (run.evolveWatcher) {
          const stoppedNow = run.stoppedByUser || abortController.signal.aborted || this.stopped;
          if (!stoppedNow) {
            // Flush non-finish milestones (baseline, rounds, alerts) now; finish card is flushed right after final card.
            await run.evolveWatcher.flush({ ignoreBackoff: true }).catch(() => {});
          }
          if (stoppedNow) {
            await run.evolveWatcher.stop({ abort: true }).catch(() => {});
          }
        }
      }

      const finalCid = result?.conversationId || run.conversationId;
      let finalStatus;
      if (run.stoppedByUser || result?.aborted || result?.status === "STOPPED") {
        finalStatus = "stopped";
      } else if (result?.status === "TIMEOUT" || result?.timedOut) {
        finalStatus = "timeout";
      } else if (result?.status === "BLOCKED" || result?.permissionDenied) {
        finalStatus = "blocked";
      } else if (runErr || result?.status !== "SUCCESS") {
        finalStatus = "error";
      } else {
        finalStatus = "done";
      }

      if (finalStatus !== "blocked") {
        run.permissionPrompt = "";
      } else if (!run.permissionPrompt) {
        run.permissionPrompt =
          result?.error ||
          "Antigravity paused or denied an approval prompt in headless mode. Adjust policy or send `/stop`.";
      }

      const durationSec =
        result?.durationSeconds || Math.max(1, Math.floor((this.now() - run.startedAt) / 1000));
      const finalResponse = result?.response || "";
      const rawFinalError = runErr ? runErr.message : result?.error || "";
      const finalError =
        finalStatus === "timeout"
          ? `${rawFinalError || `Antigravity hit FEISHU_AGY_PRINT_TIMEOUT (${this.config.agyPrintTimeout}) before the turn completed.`}\nSet FEISHU_AGY_PRINT_TIMEOUT=0s in ~/.config/feishu-bridge.env for unlimited turns, or reply directly to resume.`
          : rawFinalError;

      // Single atomic state write for BOTH scope pointer AND session ownership/metadata,
      // refusing to attach, relaunch, or start a post-turn watcher if another scope owns `finalCid`.
      let ownedElsewhere = false;
      if (finalCid) {
        const existingSession = this.state.getSession(finalCid);
        ownedElsewhere =
          Boolean(existingSession?.ownerScopeKey) && existingSession.ownerScopeKey !== scopeKey;
        if (!ownedElsewhere) {
          run.conversationId = finalCid;
          this.state.attachSessionAtomic(scopeKey, finalCid, run.cwd, {
            title: run.snapshot.title || run.title,
            ownerScopeKey: isFreshSession ? scopeKey : existingSession?.ownerScopeKey || scopeKey,
            ownerOpenId: isFreshSession ? event.sender_id : existingSession?.ownerOpenId || event.sender_id,
            ownerChatType: isFreshSession ? chatType : existingSession?.ownerChatType || chatType,
            status:
              finalStatus === "error"
                ? "error"
                : finalStatus === "timeout"
                  ? "timeout"
                  : finalStatus === "blocked"
                    ? "blocked"
                    : "idle",
            lastSummary: finalResponse.slice(0, 400),
            ...(run.evolveContext
              ? {
                  evolveRunId: run.evolveContext.runId,
                  evolveMode: run.evolveContext.mode,
                }
              : {}),
          });
          if (run.evolveContext?.runId) {
            this.state.updateExistingEvolveRun(run.evolveContext.runId, {
              repo: run.evolveContext.repo || run.cwd,
              conversationId: finalCid,
            });
          }
        }
      }

      // If an evolve/optimize turn ended awaiting interview answers or user action, use waiting_input style!
      let finalCardStatus = finalStatus;
      if (finalStatus === "done" && run.evolveContext?.runId) {
        const evoRec = this.state.getEvolveRun(run.evolveContext.runId,run.evolveContext.repo || run.cwd);
        const latestEvoSnap = run.evolveSnapshot || run.evolveWatcher?.getSnapshot?.() || null;
        if (
          evoRec?.pendingInit ||
          latestEvoSnap?.phase === "PAUSED_DEADLOCK" ||
          latestEvoSnap?.phase === "WAITING_VERIFIER" ||
          latestEvoSnap?.phase === "RELEASE_READY"
        ) {
          finalCardStatus = "waiting_input";
        }
      }

      activityTracker?.finalize(finalStatus);

      await dashboard.flush(
        renderDashboard(
          finalStatus,
          finalStatus === "stopped"
            ? "Stopped by user. Session remains resumable."
            : finalStatus === "timeout"
              ? `Timed out at FEISHU_AGY_PRINT_TIMEOUT (${this.config.agyPrintTimeout}). Reply to resume or set 0s for unlimited turns.`
              : finalStatus === "blocked"
                ? "Action needed — adjust headless approval policy or send /stop."
                : finalStatus === "error"
                  ? "Turn ended with an error. See final card below."
                  : finalCardStatus === "waiting_input"
                    ? "Waiting for your reply or confirmation."
                    : "Turn finished.",
          { isFinal: true }
        ),
        this.shutdownController.signal
      );

      // Detect actual truncation at ANY maxCardBytes (including 4096B) and separate sendCard / sendMarkdown try-catches!
      const { card: finalCard, responseTruncated } = buildFinalCardWithMeta({group:chatType==="group",
        status: finalCardStatus,
        conversationId: finalCid,
        title: run.snapshot.title || run.title,
        response: finalResponse,
        error: finalError,
        durationSec,
        usage: result?.usage || null,
        boardCount: run.boardPostsInTurn,
        cwd: run.cwd,
        maxCardBytes: this.config.maxCardBytes,
      });

      try {
        await this.lark.sendCard({
          chatId,
          card: finalCard,
          signal: this.shutdownController.signal,
          idempotencyKey: makeIdempotencyKey(`fin_${runId.slice(0, 8)}`),
        });
      } catch (err) {
        this.logger("error", `Failed to send final card: ${err.message}`);
      }

      if (chatType!=="group" && responseTruncated && finalResponse.trim()) {
        try {
          await this.lark.sendMarkdown({
            chatId,
            markdown: truncateForFeishuPost(
              finalResponse.trim(),
              OVERFLOW_POST_MAX_BYTES,
              "\n… *(truncated)*"
            ),
            signal: this.shutdownController.signal,
            idempotencyKey: makeIdempotencyKey(`md_${runId.slice(0, 8)}`),
          });
        } catch (err) {
          this.logger("error", `Failed to send overflow markdown response: ${err.message}`);
          await this.#sendNoticeSafe(chatId, {
            title: "⚠️ Full Output Delivery Failed",
            template: "orange",
            body: "The overflow follow-up message could not be delivered to Feishu.",
          });
        }
      }

      // Now flush any terminal Evolve Summary & Best Pick card LAST so it sits right above the mobile keyboard!
      let hasPendingEvolve = false;
      if (run.evolveWatcher) {
        const stoppedNow = run.stoppedByUser || abortController.signal.aborted || this.stopped;
        if (!stoppedNow) {
          run.evolveWatcher.setAllowFinishDelivery(true);
          await run.evolveWatcher.flush({ ignoreBackoff: true }).catch(() => {});
          hasPendingEvolve = run.evolveWatcher.hasPendingUndelivered();
        }
        await run.evolveWatcher.stop({ abort: stoppedNow }).catch(() => {});
      }
      // Reconcile durable status whenever a resume reservation was committed (even if agy spawn failed
      // before onInit), respecting the monotonic lastRev floor so an unchanged STOPPED run does not
      // stay marked "active" in a protected 500-cap slot.
      if (reservationCommitted && run.evolveContext?.isResume && run.evolveContext?.runId) {
        const latestRead = readEvolveRunPublic(
          this.config.evolveStateDir,
          run.evolveContext.repo || run.cwd,
          run.evolveContext.runId
        );
        const minRev = this.state.getEvolveMinRev(scopeKey, run.evolveContext.runId, run.evolveContext.repo || run.cwd);
        if (latestRead.ok && latestRead.snapshot && (minRev < 0 || latestRead.snapshot.rev >= minRev)) {
          this.state.updateExistingEvolveRun(run.evolveContext.runId, {
            repo: run.evolveContext.repo || run.cwd,
            mode: latestRead.snapshot.mode,
            pendingInit: false,
            status: TERMINAL_EVOLVE_PHASES.has(latestRead.snapshot.phase)
              ? latestRead.snapshot.phase.toLowerCase()
              : "active",
          });
        }
      }

      const queued = !this.stopped && !run.stoppedByUser ? run.queuedPrompt : null;
      const hasPendingBoard = Boolean(run.watcher?.hasPendingUndelivered?.());

      // Release locks and immediately hand off to queued follow-up in the same synchronous tick
      // using the stopEpoch captured when the follow-up was queued!
      if (isCurrentRun()) {
        this.activeRuns.delete(scopeKey);
      }
      if (run.lockedConversationId && this.activeConversations.get(run.lockedConversationId) === scopeKey) {
        this.activeConversations.delete(run.lockedConversationId);
      }
      if (finalCid && this.activeConversations.get(finalCid) === scopeKey) {
        this.activeConversations.delete(finalCid);
      }

      if (queued && !this.stopped) {
        if ((this.scopeStopEpoch.get(scopeKey) || 0) !== queued.stopEpoch) {
          return;
        }
        if (finalCid && !ownedElsewhere) {
          const evoRec = run.evolveContext?.runId
            ? this.state.getEvolveRun(run.evolveContext.runId,run.evolveContext.repo || run.cwd)
            : null;
          const safeQueuedEvolve =
            run.evolveContext && !evoRec?.stoppedByUser
              ? {
                  runId: run.evolveContext.runId,
                  mode: run.evolveContext.mode,
                  repo: run.evolveContext.repo,
                }
              : null;
          void this.#launchTurn({
            scopeKey,
            event: queued.triggerEvent,
            prompt: queued.text,
            displayTitle: run.snapshot.title || run.title,
            conversationId: finalCid,
            cwd: safeQueuedEvolve?.repo || run.cwd,
            stopEpoch: queued.stopEpoch,
            evolveContext: safeQueuedEvolve,
          });
        } else {
          await this.#sendNoticeSafe(chatId, {
            title: "⚠️ Queued Follow-Up Not Run",
            template: "orange",
            body: "Your queued follow-up could not run because the previous turn did not produce an owned session. Send `/new <task>` to try again.",
          });
        }
        return;
      }

      if (
        finalCid &&
        !ownedElsewhere &&
        !this.stopped &&
        !run.stoppedByUser &&
        finalStatus !== "stopped" &&
        this.config.postTurnWatchMs > 0
      ) {
        const meta = readSwarmMetadata(this.config.agyHome, finalCid);
        if ((finalStatus === "done" && meta.activeNonCoordinatorWorkers > 0) || hasPendingBoard) {
          this.#startPostTurnWatcher({
            scopeKey,
            conversationId: finalCid,
            chatId,
            chatType,
            triggerMessageId: run.triggerMessageId,
            streamMode,
            initialPending: hasPendingBoard,
            targetMinSeq: run.watcher?.getMaxSeenSeq?.() || 0,
          });
        }
      }

      if (
        run.evolveContext?.runId &&
        !this.stopped &&
        !run.stoppedByUser &&
        finalStatus !== "stopped" &&
        this.config.postTurnWatchMs > 0
      ) {
        const evoRec = this.state.getEvolveRun(run.evolveContext.runId,run.evolveContext.repo || run.cwd);
        const latestEvoSnap = run.evolveSnapshot || run.evolveWatcher?.getSnapshot?.() || null;
        const stillActive =
          latestEvoSnap &&
          !PAUSED_OR_TERMINAL_EVOLVE_PHASES.has(latestEvoSnap.phase);
        if (!evoRec?.stoppedByUser && (stillActive || hasPendingEvolve)) {
          this.#startPostTurnEvolveWatcher({
            scopeKey,
            runId: run.evolveContext.runId,
            repo: run.evolveContext.repo || run.cwd,
            chatId,
            chatType,
            triggerMessageId: run.triggerMessageId,
          });
        }
      }
    };

    run.completionPromise = executeAndFinalize().catch((err) => {
      this.logger("error", `Unexpected run error: ${err.message}`);
      if (isCurrentRun()) this.activeRuns.delete(scopeKey);
      if (run.lockedConversationId && this.activeConversations.get(run.lockedConversationId) === scopeKey) {
        this.activeConversations.delete(run.lockedConversationId);
      }
    });
  }

  /**
   * Continue streaming worker board cards after a print turn exits when non-coordinator
   * Swarm workers are still actively executing in the background.
   */
  #startPostTurnWatcher({
    scopeKey,
    conversationId,
    chatId,
    chatType,
    triggerMessageId,
    streamMode,
    initialPending = false,
    targetMinSeq = 0,
  }) {
    if (this.postTurnWatchers.has(conversationId)) return;
    const session = this.state.getSession(conversationId);
    const initialWatermark = session?.boardWatermark || null;
    const postAbortController = new AbortController();
    let maxTimer = null;
    let boardMissingSince = 0;
    const missingBoardGraceMs = Math.max(30_000, this.config.boardPollIntervalMs * 2);

    const watcher = new SwarmWatcher({
      agyHome: this.config.agyHome,
      conversationId,
      initialWatermark,
      initialPending,
      targetMinSeq,
      pollIntervalMs: this.config.boardPollIntervalMs,
      onEntry: async (entry, snap) => {
        if (this.stopped || watcher.aborted || postAbortController.signal.aborted) return;
        if (!shouldEmitWorkerCard(entry, streamMode)) return;
        await this.#sendWorkerBoardCard(
          {
            chatId,
            chatType,
            triggerMessageId,
            conversationId,
            snapshot: snap,
            abortController: postAbortController,
            get stoppedByUser() {
              return watcher.aborted || postAbortController.signal.aborted;
            },
          },
          entry
        );
      },
      onWatermark: (wm) => {
        if (this.stopped || watcher.aborted || postAbortController.signal.aborted) return;
        this.state.updateBoardWatermark(conversationId, wm);
      },
      onDrainComplete: ({ hasPendingUndelivered, boardHasContent, membersFound, snapshot }) => {
        if (this.stopped || watcher.aborted || hasPendingUndelivered || !membersFound) return;
        if (!boardHasContent) {
          // Use elapsed wall time for missing OR newly-created 0-byte board.jsonl so fs.watch
          // bursts or 0-byte file creation don't prematurely retire the watcher before seq 1 arrives.
          const nowMs = this.now();
          if (!boardMissingSince) boardMissingSince = nowMs;
          if (nowMs - boardMissingSince < missingBoardGraceMs) return;
        } else {
          boardMissingSince = 0;
        }
        let activeWorkers = 0;
        for (const [name, m] of Object.entries(snapshot.members || {})) {
          if (!m || m.killed || name === "coordinator" || m.role === "coordinator") continue;
          if (m.wake_mode === "working" || m.phase === "RUNNING") activeWorkers += 1;
        }
        if (activeWorkers === 0) {
          this.#stopPostTurnWatcher(conversationId);
        }
      },
      onError: (err) => {
        if (err?.name === "AbortError" || watcher.aborted) return;
        this.logger("warn", `Post-turn swarm watcher error (${conversationId.slice(0, 8)}): ${err.message}`);
      },
    });

    const stop = async ({ abort = true } = {}) => {
      if (abort) postAbortController.abort();
      if (maxTimer) {
        clearTimeout(maxTimer);
        maxTimer = null;
      }
      await watcher.stop({ abort });
    };

    maxTimer = setTimeout(() => {
      this.#stopPostTurnWatcher(conversationId);
    }, this.config.postTurnWatchMs);
    maxTimer.unref?.();

    this.postTurnWatchers.set(conversationId, { watcher, stop, scopeKey });
    watcher.start();
  }

  /**
   * Continue streaming evolve round progression and finish summary cards after a print
   * turn exits if the durable evolve run is still ACTIVE/WAITING_VERIFIER.
   */
  #startPostTurnEvolveWatcher({
    scopeKey,
    runId,
    repo,
    chatId,
    chatType,
    triggerMessageId,
  }) {
    const runKey=this.state.evolveRunKey(runId,repo);
    if (this.postTurnEvolveWatchers.has(runKey)) return;
    const initialWatermark = this.state.getEvolveWatermark(scopeKey, runId, repo);
    const postAbortController = new AbortController();
    let maxTimer = null;

    const watcher = new EvolveWatcher({exact:true,
      evolveStateDir: this.config.evolveStateDir,
      repo,
      runId,
      initialWatermark,
      pollIntervalMs: this.config.evolvePollIntervalMs,
      getMinRev: () => this.state.getEvolveMinRev(scopeKey, runId, repo),
      now: this.now,
      onSnapshot: (snap) => {
        if (this.stopped || watcher.aborted || postAbortController.signal.aborted) return;
        this.state.updateExistingEvolveRun(runId, {
          repo: repo,
          mode: snap.mode,
          pendingInit: false,
          status: TERMINAL_EVOLVE_PHASES.has(snap.phase) ? snap.phase.toLowerCase() : "active",
        });
      },
      onMilestone: async (m, snap) => {
        if (this.stopped || watcher.aborted || postAbortController.signal.aborted) return;
        await this.#sendEvolveMilestoneCard(
          {
            scopeKey,
            chatId,
            chatType,
            triggerMessageId,
            abortController: postAbortController,
            get stoppedByUser() {
              return watcher.aborted || postAbortController.signal.aborted;
            },
          },
          m,
          snap
        );
      },
      onWatermark: (wm) => {
        if (this.stopped || watcher.aborted || postAbortController.signal.aborted) return;
        this.state.updateEvolveWatermark(scopeKey, runId, wm, repo);
      },
      onDrainComplete: ({ snapshot, hasPendingUndelivered }) => {
        if (this.stopped || watcher.aborted || hasPendingUndelivered) return;
        if (snapshot && PAUSED_OR_TERMINAL_EVOLVE_PHASES.has(snapshot.phase)) {
          this.#stopPostTurnEvolveWatcher(runId, repo);
        }
      },
      onError: (err) => {
        if (err?.name === "AbortError" || watcher.aborted) return;
        this.logger("warn", `Post-turn evolve watcher error (${runId.slice(0, 12)}): ${err.message}`);
      },
    });

    const stop = async ({ abort = true } = {}) => {
      if (abort) postAbortController.abort();
      if (maxTimer) {
        clearTimeout(maxTimer);
        maxTimer = null;
      }
      await watcher.stop({ abort });
    };

    maxTimer = setTimeout(() => {
      this.#stopPostTurnEvolveWatcher(runId, repo);
    }, this.config.postTurnWatchMs);
    maxTimer.unref?.();

    this.postTurnEvolveWatchers.set(runKey, { watcher, stop, scopeKey });
    watcher.start();
  }

  /**
   * Send an evolve lifecycle milestone card with deterministic <= 50-char idempotency key.
   * Baseline, Alert, and Final Summary go directly to `chatId` so mobile users never miss them.
   * Round cards go directly to `chatId` in DM and in-thread in group chats (with fallback).
   * Throws on delivery failure so EvolveWatcher holds its watermark and retries with backoff.
   */
  async #sendEvolveMilestoneCard(run, milestone, snap) {
    if (run.chatType==="group") snap=groupSnapshot(snap);
    const abortSignal = run.abortController?.signal || null;
    if (this.stopped || run.stoppedByUser || abortSignal?.aborted) {
      return;
    }

    const idemKey = `ev_${sha256(`${run.scopeKey}:${snap.runKey ?? snap.runId}:${milestone.kind}:${milestone.key}`).slice(0, 32)}`;

    if (milestone.kind === "baseline") {
      const card = buildEvolveStartCard(snap, { maxCardBytes: this.config.maxCardBytes });
      await this.lark.sendCard({
        chatId: run.chatId,
        card,
        idempotencyKey: idemKey,
        signal: abortSignal,
      });
      return;
    }

    if (milestone.kind === "alert") {
      if(milestone.ticket) snap={...snap,activeTicket:snap.activeTickets.find(t=>t.id===milestone.ticket),
        missingEvidence:milestone.seat};
      const card = buildEvolveAlertCard(snap, {
        alertType: milestone.alertType || snap.phase,
        maxCardBytes: this.config.maxCardBytes,
      });
      await this.lark.sendCard({
        chatId: run.chatId,
        card,
        idempotencyKey: idemKey,
        signal: abortSignal,
      });
      return;
    }

    if (milestone.kind === "finish") {
      const { card, pathsTruncated, allFiles } = buildEvolveSummaryCardWithMeta(snap, {
        maxCardBytes: this.config.maxCardBytes,
      });
      await this.lark.sendCard({
        chatId: run.chatId,
        card,
        idempotencyKey: idemKey,
        signal: abortSignal,
      });
      if (pathsTruncated && allFiles.length > 0 && !this.stopped && !run.stoppedByUser && !abortSignal?.aborted) {
        const overflowPrefix = `ep_${sha256(`${run.scopeKey}:${snap.runKey ?? snap.runId}:${milestone.key}:paths`).slice(0, 32)}`;
        await this.#sendEvolveOverflowPaths(run.chatId, snap.runId, allFiles, {
          keyPrefix: overflowPrefix,
          signal: abortSignal,
        });
      }
      if (!snap.pathsHidden && snap.phase === "RELEASE_READY" && snap.finalist?.manifestVerified && snap.finalist?.contentSha256) {
        this.verifiedPreviewEventSeq.set(`${run.scopeKey}:${snap.runKey || snap.runId}`, this.#currentIngressHead());
      }
      return;
    }

    if (milestone.kind === "round") {
      const card = buildEvolveRoundCard(snap, {
        missedCount: milestone.missedCount || 1,
        maxCardBytes: this.config.maxCardBytes,
      });
      const threadIdemKey = `ev_t_${sha256(`${run.scopeKey}:${snap.runKey ?? snap.runId}:${milestone.key}:t`).slice(0, 32)}`;
      const directIdemKey = `ev_d_${sha256(`${run.scopeKey}:${snap.runKey ?? snap.runId}:${milestone.key}:d`).slice(0, 32)}`;
      const chatMeta = this.state.getChatMeta(run.chatId);
      const tryGroupThread =
        run.chatType === "group" &&
        this.config.replyInThread &&
        chatMeta.threadSupported !== false &&
        Boolean(run.triggerMessageId);

      if (tryGroupThread) {
        try {
          await this.lark.replyCard({
            messageId: run.triggerMessageId,
            card,
            replyInThread: true,
            idempotencyKey: threadIdemKey,
            signal: abortSignal,
          });
          return;
        } catch (err) {
          if (this.stopped || run.stoppedByUser || abortSignal?.aborted || err?.name === "AbortError") {
            return;
          }
          if (isThreadUnsupportedError(err)) {
            this.state.setChatThreadSupported(run.chatId, false);
          } else {
            throw err;
          }
        }
      }

      if (this.stopped || run.stoppedByUser || abortSignal?.aborted) {
        return;
      }
      await this.lark.sendCard({
        chatId: run.chatId,
        card,
        idempotencyKey: directIdemKey,
        signal: abortSignal,
      });
    }
  }

  /**
   * Send a per-worker board card with deterministic idempotency keys derived from
   * `(conversationId, seq, channel)` so retries never duplicate delivered cards.
   * Passes AbortSignal to LarkClient so `/stop` cancels 429 retries immediately.
   * Throws on delivery failure so SwarmWatcher holds its watermark and retries with backoff.
   */
  async #sendWorkerBoardCard(run, entry) {
    const abortSignal = run.abortController?.signal || null;
    if (this.stopped || run.stoppedByUser || abortSignal?.aborted) {
      return;
    }
    if(run.chatType==="group") return;
    const card = buildWorkerEntryCard({
      entry,
      conversationId: run.conversationId,
      members: run.snapshot.members,
      maxCardBytes: this.config.maxCardBytes,
    });
    const seqPart = entry?.seq ?? 0;
    const threadIdemKey = `swm_t_${sha256(`${run.conversationId}:${seqPart}:t`).slice(0, 32)}`;
    const directIdemKey = `swm_d_${sha256(`${run.conversationId}:${seqPart}:d`).slice(0, 32)}`;
    const chatMeta = this.state.getChatMeta(run.chatId);
    const tryThread =
      this.config.replyInThread &&
      chatMeta.threadSupported !== false &&
      Boolean(run.triggerMessageId);

    if (tryThread) {
      try {
        await this.lark.replyCard({
          messageId: run.triggerMessageId,
          card,
          replyInThread: true,
          idempotencyKey: threadIdemKey,
          signal: abortSignal,
        });
        return;
      } catch (err) {
        if (this.stopped || run.stoppedByUser || abortSignal?.aborted || err?.name === "AbortError") {
          return;
        }
        if (isThreadUnsupportedError(err)) {
          this.state.setChatThreadSupported(run.chatId, false);
          this.logger("warn", "Chat rejected threaded replies; caching threadSupported=false.");
          if (run.chatType === "group") return;
        } else {
          this.logger("warn", `Worker card thread reply failed (holding watermark): ${err.message}`);
          throw err;
        }
      }
    }

    if (this.stopped || run.stoppedByUser || abortSignal?.aborted) {
      return;
    }
    if (run.chatType !== "group") {
      await this.lark.sendCard({
        chatId: run.chatId,
        card,
        idempotencyKey: directIdemKey,
        signal: abortSignal,
      });
    }
  }

  async #notifyActiveChatsOfReconnect(reconnectCount) {
    const notifiedChats = new Set();
    for (const run of this.activeRuns.values()) {
      if (notifiedChats.has(run.chatId)) continue;
      notifiedChats.add(run.chatId);
      await this.#sendNoticeSafe(run.chatId, {
        title: "🔄 Reconnected to Feishu Event Stream",
        template: "blue",
        body: `Reconnected (attempt #${reconnectCount}). Messages sent during the brief disconnect may have been missed — resend if needed.`,
      });
    }
  }

  async #sendNoticeSafe(chatId, opts) {
    try {
      const card = buildNoticeCard({ ...opts, maxCardBytes: this.config.maxCardBytes });
      await this.lark.sendCard({ chatId, card, signal: this.shutdownController.signal });
    } catch (err) {
      this.logger("warn", `Notice card send failed: ${err.message}`);
    }
  }
}
