import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  buildDashboardCard,
  buildFinalCard,
  buildFinalCardWithMeta,
  buildSessionPickerCard,
  buildSessionPickerCardWithMeta,
  buildWorkerEntryCard,
  classifyBoardEntry,
  enforceCardBudget,
  FINAL_CARD_RESPONSE_MAX_BYTES,
  measurePatchEnvelopeBytes,
  shouldEmitWorkerCard,
  summarizeDisplayTitle,
  truncateForFeishuPost,
  truncateUtf8,
} from "../lib/cards.mjs";
import { InstanceLock, StateStore } from "../lib/state.mjs";

test("truncateUtf8 never splits multibyte UTF-8 characters or exceeds tiny maxBytes", () => {
  const text = "🐝中文测试🚀".repeat(50);
  const truncated = truncateUtf8(text, 64);
  assert.ok(Buffer.byteLength(truncated, "utf8") <= 64);
  assert.equal(truncated.includes("\uFFFD"), false);
  assert.equal(Buffer.from(truncated, "utf8").toString("utf8"), truncated);

  // Tiny budgets smaller than 3-byte ellipsis must still obey <= maxBytes strictly!
  assert.ok(Buffer.byteLength(truncateUtf8("你好", 1), "utf8") <= 1);
  assert.ok(Buffer.byteLength(truncateUtf8("你好", 2), "utf8") <= 2);
  assert.equal(truncateUtf8("hello", 2), "he");
  assert.equal(truncateUtf8("hello", 0), "");

  assert.equal(
    summarizeDisplayTitle(
      "基于 /Users/zhuofan/.local/share/all-in-1-swarm/evolve/assets/hdw-blindtest-qingshen-v2/evolve_config_template.json 和隔离基线 /Users/zhuofan/Projects/hdw-v2-baseline 启动全新的 v2 evolution（目标冲击 90+ 分），按以下架构与弹性参数配置",
      { prefix: "Evolve" }
    ),
    "Evolve: hdw-v2-baseline · 启动全新的 v2 evolution（目标冲击 90+ 分）"
  );
  assert.equal(
    summarizeDisplayTitle(
      "使用 /Users/zhuofan/.local/share/all-in-1-swarm/evolve/assets/hdw-blindtest-qingshen-v2/evolve_config_template.json 优化 hong-dao-writer 写小说质量",
      { prefix: "Evolve" }
    ),
    "Evolve: 优化 hong-dao-writer 写小说质量"
  );
  assert.equal(
    summarizeDisplayTitle("/Users/zhuofan/Projects/hdw-v2-baseline", { prefix: "Evolve" }),
    "Evolve: hdw-v2-baseline"
  );

  // Double-encoded outer Feishu POST envelope (including Go encoding/json <>& + U+2028/U+2029 escaping) stays <= 24KB!
  const quoteHeavy = '<tag>&\u2028\u2029"line"\\n\n中文'.repeat(4000);
  const safePost = truncateForFeishuPost(quoteHeavy, 24_000);
  const escapeGo = (s) => s.replace(/[<>&\u2028\u2029]/g, "\\u003c");
  const innerPost = escapeGo(JSON.stringify({ zh_cn: { content: [[{ tag: "md", text: safePost }]] } }));
  const outerPost = escapeGo(
    JSON.stringify({
      receive_id: "oc_00000000000000000000000000000000",
      msg_type: "post",
      content: innerPost,
    })
  );
  assert.ok(Buffer.byteLength(outerPost, "utf8") <= 24_000);
  // Tiny custom maxEnvelopeBytes smaller than suffix still obeys <= maxEnvelopeBytes
  assert.equal(truncateForFeishuPost("hello world", 50), "");
});

test("buildFinalCardWithMeta detects truncation at small maxCardBytes and buildSessionPickerCardWithMeta syncs rows", () => {
  const { card, responseTruncated } = buildFinalCardWithMeta({
    status: "done",
    conversationId: "11111111-2222-3333-4444-555555555555",
    response: "A".repeat(6500),
    maxCardBytes: 4096,
  });
  assert.equal(responseTruncated, true);
  assert.ok(measurePatchEnvelopeBytes(card) <= 4096);

  // Picker with 10 long items at small maxCardBytes trims displayedItems to match rendered card!
  const tenItems = Array.from({ length: 10 }, (_, i) => ({
    conversationId: `12345678-1111-2222-3333-44444444440${i}`,
    title: `Long session title number ${i} ${"x".repeat(80)}`,
    isSwarm: true,
    workerCount: 3,
    updatedAt: Date.now() - i * 1000,
  }));
  const pickerMeta = buildSessionPickerCardWithMeta({ items: tenItems, maxCardBytes: 1400 });
  assert.ok(pickerMeta.displayedItems.length >= 1 && pickerMeta.displayedItems.length < 10);
  assert.equal(JSON.stringify(pickerMeta.card).includes("**10.**"), false);
  assert.ok(measurePatchEnvelopeBytes(pickerMeta.card) <= 1400);

  // Stress enforceCardBudget with huge title/subtitle/tags + tiny budget
  const clamped = enforceCardBudget(
    {
      schema: "2.0",
      header: {
        title: { tag: "plain_text", content: "T".repeat(300) },
        subtitle: { tag: "plain_text", content: "S".repeat(300) },
        text_tag_list: [
          { tag: "text_tag", text: { tag: "plain_text", content: "tag1" } },
          { tag: "text_tag", text: { tag: "plain_text", content: "tag2" } },
        ],
      },
      body: {
        elements: Array.from({ length: 10 }, () => ({ tag: "markdown", content: "X".repeat(500) })),
      },
    },
    600
  );
  assert.ok(measurePatchEnvelopeBytes(clamped) <= 600);

  // Missing conversationId in picker item must not throw
  const safePicker = buildSessionPickerCard({ items: [{ title: "No ID" }] });
  assert.ok(JSON.stringify(safePicker).includes("unknown"));

  // Timeout final card renders orange TIMED OUT template with resume & timeout guidance
  const timeoutMeta = buildFinalCardWithMeta({
    status: "timeout",
    conversationId: "11111111-2222-3333-4444-555555555555",
    error: "print timeout after 900s",
    durationSec: 900,
    maxCardBytes: 4096,
  });
  assert.equal(timeoutMeta.card.header.template, "orange");
  assert.ok(JSON.stringify(timeoutMeta.card).includes("TIMED OUT"));
  assert.ok(JSON.stringify(timeoutMeta.card).includes("FEISHU_AGY_PRINT_TIMEOUT=0s"));
});

test("Card 2.0 builders enforce double-encoded <= 24KB budget and <= 3 tags", () => {
  assert.equal(FINAL_CARD_RESPONSE_MAX_BYTES, 7000);
  const hugeText = "你好世界🐝 **Swarm progress** ".repeat(4000);
  const workerCard = buildWorkerEntryCard({
    entry: { seq: 42, agent: "codex-worker", text: hugeText, time: "2026-12-08 10:00:00" },
    conversationId: "11111111-2222-3333-4444-555555555555",
    members: { "codex-worker": { model: "gpt-6.2-sol", phase: "RUNNING", wake_mode: "working" } },
    maxCardBytes: 24_576,
  });

  assert.equal(workerCard.schema, "2.0");
  assert.equal(workerCard.config.width_mode, "default");
  assert.ok(workerCard.header.text_tag_list.length <= 3);
  assert.ok(measurePatchEnvelopeBytes(workerCard) <= 24_576);

  const manyMembers = {};
  for (let i = 0; i < 12; i += 1) {
    manyMembers[`worker-${i}`] = {
      role: i === 0 ? "coordinator" : "worker",
      phase: "RUNNING",
      wake_mode: i % 2 === 0 ? "working" : "mentions",
      model: "model-x",
    };
  }
  const dash = buildDashboardCard({
    status: "running",
    title: "Refactor auth",
    conversationId: "11111111-2222-3333-4444-555555555555",
    cwd: "/workspace/my-app",
    elapsedSec: 125,
    members: manyMembers,
    queuedCount: 1,
    latestEntry: { seq: 5, agent: "glm-worker", text: "[done] Built login card" },
  });
  assert.equal(dash.header.template, "wathet");
  assert.ok(dash.header.text_tag_list.length <= 3);
  assert.ok(JSON.stringify(dash).includes("+6 more workers"));
  assert.ok(measurePatchEnvelopeBytes(dash) <= 24_576);

  const finalCard = buildFinalCard({
    status: "error",
    conversationId: "11111111-2222-3333-4444-555555555555",
    error: "E".repeat(20_000),
    response: "R".repeat(20_000),
    durationSec: 42,
    maxCardBytes: 24_576,
  });
  assert.equal(finalCard.header.template, "red");
  assert.ok(measurePatchEnvelopeBytes(finalCard) <= 24_576);

  const picker = buildSessionPickerCard({
    items: [
      {
        conversationId: "11111111-2222-3333-4444-555555555555",
        shortId: "11111111",
        title: "Feishu bridge",
        isSwarm: true,
        workerCount: 4,
        busy: true,
        updatedAt: Date.now() - 120_000,
      },
    ],
    activeConversationId: "11111111-2222-3333-4444-555555555555",
    nonce: "ab12",
  });
  assert.equal(picker.schema, "2.0");
  assert.ok(JSON.stringify(picker).includes("11111111"));
});

test("classifyBoardEntry and shouldEmitWorkerCard filter briefs vs significant updates", () => {
  const brief = { seq: 1, agent: "coordinator", kind: "brief", text: "@glm-worker You are..." };
  const routine = { seq: 2, agent: "glm-worker", text: "Reading src/index.js" };
  const done = { seq: 3, agent: "glm-worker", text: "@verifier [done] Implemented parser" };
  const question = { seq: 4, agent: "codex-worker", text: "Should we use strict mode?" };

  assert.equal(classifyBoardEntry(brief), "brief");
  assert.equal(classifyBoardEntry(routine), "update");
  assert.equal(classifyBoardEntry(done), "significant");
  assert.equal(classifyBoardEntry(question), "significant");

  assert.equal(shouldEmitWorkerCard(brief, "compact"), false);
  assert.equal(shouldEmitWorkerCard(routine, "compact"), false);
  assert.equal(shouldEmitWorkerCard(done, "compact"), true);
  assert.equal(shouldEmitWorkerCard(question, "compact"), true);
  assert.equal(shouldEmitWorkerCard(brief, "full"), true);
  assert.equal(shouldEmitWorkerCard(done, "skip"), false);
});

test("StateStore enforces 0700/0600, deferred recovery, evicted picker guard, and race-free InstanceLock", () => {
  const dir = mkdtempSync(join(tmpdir(), "feishu-state-"));
  const stateDir = join(dir, "store");
  let fakeNow = 1_700_000_000_000;

  try {
    const lock1 = new InstanceLock(stateDir);
    lock1.acquire();

    // Live PID lock must reject second instance
    const lock2 = new InstanceLock(stateDir);
    assert.throws(() => lock2.acquire(), /already running/);
    lock1.release();

    // Stale PID lock is reclaimed cleanly
    writeFileSync(
      join(stateDir, "bridge.lock"),
      JSON.stringify({ pid: 999999, token: "stale" })
    );
    lock2.acquire();
    lock2.release();

    const store1 = new StateStore(stateDir, { now: () => fakeNow });
    assert.equal(store1.claimMessage("om_msg_1", "oc_chat_1"), true);
    assert.equal(store1.claimMessage("om_msg_1", "oc_chat_1"), false);
    assert.equal(store1.claimMessage("om_msg_2", "oc_chat_1"), true);
    store1.completeMessage("om_msg_2", "done");

    const dirMode = statSync(stateDir).mode & 0o777;
    const fileMode = statSync(join(stateDir, "state.json")).mode & 0o777;
    assert.equal(dirMode, 0o700);
    assert.equal(fileMode, 0o600);

    // Loading without recoverOnLoad does NOT mutate state; recoverInterrupted() marks received -> interrupted
    const store2 = new StateStore(stateDir, { now: () => fakeNow, recoverOnLoad: false });
    assert.equal(store2.data.dedup.om_msg_1.status, "received");
    store2.recoverInterrupted();
    assert.equal(store2.data.dedup.om_msg_1.status, "interrupted");
    assert.equal(store2.data.dedup.om_msg_2.status, "done");
    assert.equal(store2.claimMessage("om_msg_1", "oc_chat_1"), false);

    // Picker snapshot eviction even after 55 pickers (> 50 knownPickerIds ring buffer)
    for (let i = 1; i <= 55; i += 1) {
      fakeNow += 1000;
      store2.savePickerSnapshot("default:oc_1:ou_1", {
        messageId: `om_picker_${i}`,
        nonce: `p${i}`,
        items: [{ conversationId: `11111111-2222-3333-4444-5555555500${String(i).padStart(2, "0")}`, title: `S${i}` }],
      });
    }
    const evicted = store2.resolvePickerSnapshot("default:oc_1:ou_1", {
      replyToMessageId: "om_picker_1",
      ttlMs: 60_000,
    });
    assert.equal(evicted.evicted, true);

    const latest = store2.resolvePickerSnapshot("default:oc_1:ou_1", {
      replyToMessageId: "om_picker_55",
      ttlMs: 60_000,
    });
    assert.equal(latest.matchedByReply, true);
    assert.equal(latest.snapshot.items[0].title, "S55");

    // Replying inside a thread where replyToMessageId is an intermediate message
    // but rootId is still an active picker MUST match rootId (not false-evict)!
    const viaRoot = store2.resolvePickerSnapshot("default:oc_1:ou_1", {
      replyToMessageId: "om_intermediate_reply",
      rootId: "om_picker_55",
      ttlMs: 60_000,
    });
    assert.equal(viaRoot.matchedByReply, true);
    assert.equal(viaRoot.snapshot.items[0].title, "S55");

    // Unrelated reply (not a picker ID) falls back to latest picker instead of false-evicting
    const unrelatedReply = store2.resolvePickerSnapshot("default:oc_1:ou_1", {
      replyToMessageId: "om_random_user_msg",
      ttlMs: 60_000,
    });
    assert.equal(unrelatedReply.evicted, undefined);
    assert.equal(unrelatedReply.snapshot.items[0].title, "S55");

    fakeNow += 120_000;
    const expired = store2.resolvePickerSnapshot("default:oc_1:ou_1", {
      replyToMessageId: "om_picker_55",
      ttlMs: 60_000,
    });
    assert.equal(expired.expired, true);

    // Corrupt state.json (invalid JSON or non-plain-object fields like sessions: []) must fail closed
    writeFileSync(join(stateDir, "state.json"), JSON.stringify({ sessions: [] }));
    assert.throws(() => new StateStore(stateDir), /Corrupt field "sessions"/);
    writeFileSync(join(stateDir, "state.json"), "{corrupt-json");
    assert.throws(() => new StateStore(stateDir), /Corrupt JSON/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
