import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { FeishuBridge } from "../lib/bridge.mjs";
import { loadConfig } from "../lib/config.mjs";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function createFakeLark({ failPatchOnce = false, failThread = false } = {}) {
  let seq = 0;
  let patchFailed = false;
  const calls = {
    sendCard: [],
    replyCard: [],
    patchCard: [],
    sendMarkdown: [],
  };

  return {
    calls,
    async sendCard(opts) {
      seq += 1;
      const messageId = `om_card_${seq}`;
      calls.sendCard.push({ ...opts, messageId });
      return { messageId, raw: { ok: true, data: { message_id: messageId } } };
    },
    async replyCard(opts) {
      if (failThread && opts.replyInThread) {
        throw new Error("Feishu error 230072: reply_in_thread unsupported in this chat");
      }
      seq += 1;
      const messageId = `om_reply_${seq}`;
      calls.replyCard.push({ ...opts, messageId });
      return { messageId, raw: { ok: true, data: { message_id: messageId } } };
    },
    async patchCard(opts) {
      calls.patchCard.push(opts);
      if (failPatchOnce && !patchFailed) {
        patchFailed = true;
        throw new Error("card patch terminal failure");
      }
      return { ok: true };
    },
    async sendMarkdown(opts) {
      seq += 1;
      const messageId = `om_md_${seq}`;
      calls.sendMarkdown.push({ ...opts, messageId });
      return { messageId };
    },
  };
}

test("turn stop cancels the live patch and bridge shutdown cancels the final patch", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "feishu-patch-stop-"));
  const cfg = loadConfig({
    env: { FEISHU_ALLOWED_OPEN_IDS: "ou_patch1", FEISHU_STATE_DIR: join(root, "state") },
    homeDir: root, cwd: root,
  });
  const lark = createFakeLark();
  lark.patchCard = async (opts) => {
    lark.calls.patchCard.push(opts);
    await delay(5000, null, { signal: opts.signal });
  };
  const bridge = new FeishuBridge({ ...cfg, cardPatchIntervalMs: 1 }, {
    larkClient: lark, includeCliTitles: false, logger: () => {},
    runAgyTurnImpl: async ({ onPermissionRequest, signal }) => {
      onPermissionRequest({ step_type: "ask_permission", text_delta: "test" });
      await delay(5000, null, { signal });
    },
  });
  t.after(async () => {
    await bridge.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const event = { chat_id: "oc_dm1", chat_type: "p2p", sender_id: "ou_patch1",
    sender_type: "user", message_type: "text" };
  const waitForPatch = async (index) => {
    const deadline = Date.now() + 2000;
    while (!lark.calls.patchCard[index] && Date.now() < deadline) await sleep(10);
    const patch = lark.calls.patchCard[index];
    assert.ok(patch?.signal && !patch.signal.aborted, "patch must receive a live cancellation signal");
    return patch;
  };
  await bridge.handleIncomingEvent({ ...event, message_id: "om_new", content: "/new test" });
  const live = await waitForPatch(0);
  await bridge.handleIncomingEvent({ ...event, message_id: "om_stop", content: "/stop" });
  assert.ok(live.signal.aborted);
  const final = await waitForPatch(1);
  await bridge.stop();
  assert.ok(final.signal.aborted);
  assert.equal(bridge.activeRuns.size, 0);
  assert.ok(!lark.calls.sendCard.some(call => call.idempotencyKey?.startsWith("rot_")));
});

test("FeishuBridge enforces auth, bot/edit filtering, group @bot mention (with CJK name), and atomic dedup", async () => {
  const root = mkdtempSync(join(tmpdir(), "feishu-e2e-auth-"));
  const lark = createFakeLark();
  const cfg = loadConfig({
    env: {
      FEISHU_ALLOWED_OPEN_IDS: "ou_allowed1",
      FEISHU_ALLOWED_CHAT_IDS: "oc_dm1,oc_group1",
      FEISHU_ALLOW_GROUPS: "true",
      FEISHU_BOT_OPEN_ID: "ou_bot999",
      FEISHU_STATE_DIR: join(root, "state"),
      AGY_HOME: join(root, "agy"),
    },
    cwd: root,
    homeDir: root,
  });

  const bridge = new FeishuBridge(cfg, {
    larkClient: lark,
    includeCliTitles: false,
    logger: () => {},
  });

  try {
    const r1 = await bridge.handleIncomingEvent({
      message_id: "om_1",
      chat_id: "oc_dm1",
      chat_type: "p2p",
      sender_id: "ou_intruder",
      sender_type: "user",
      message_type: "text",
      content: "/help",
    });
    assert.equal(r1.reason, "sender_not_allowed");

    const r2 = await bridge.handleIncomingEvent({
      message_id: "om_2",
      chat_id: "oc_dm1",
      chat_type: "p2p",
      sender_id: "ou_allowed1",
      sender_type: "bot",
      message_type: "text",
      content: "/help",
    });
    assert.equal(r2.reason, "non_user_sender");

    const r3 = await bridge.handleIncomingEvent({
      message_id: "om_3",
      chat_id: "oc_dm1",
      chat_type: "p2p",
      sender_id: "ou_allowed1",
      sender_type: "user",
      message_type: "text",
      content: "/help",
      create_time: "1000",
      update_time: "2000",
    });
    assert.equal(r3.reason, "message_edit");

    // Group mention of a colleague (not FEISHU_BOT_OPEN_ID) must be rejected!
    const r4 = await bridge.handleIncomingEvent({
      message_id: "om_4",
      chat_id: "oc_group1",
      chat_type: "group",
      sender_id: "ou_allowed1",
      sender_type: "user",
      message_type: "text",
      content: "@_user_1 /stop",
      mentions: [{ id: "ou_colleague", key: "@_user_1", name: "Alice" }],
    });
    assert.equal(r4.reason, "missing_bot_mention");

    // Group CJK @bot mention succeeds, and duplicate message_id is ignored
    const groupEvt = {
      message_id: "om_5",
      chat_id: "oc_group1",
      chat_type: "group",
      sender_id: "ou_allowed1",
      sender_type: "user",
      message_type: "text",
      content: "@蜂群机器人 /help",
      mentions: [{ id: "ou_bot999", key: "@_user_1", name: "蜂群机器人" }],
    };
    const r5 = await bridge.handleIncomingEvent(groupEvt);
    assert.equal(r5.handled, true);
    assert.equal(r5.command, "help");
    assert.equal(lark.calls.sendCard.length, 1);
    const help = lark.calls.sendCard[0].card.body.elements[0].content;
    assert.match(help, /`\/all-in-1-swarm-evolve <goal>`/);
    assert.match(help, /`\/all-in-1-swarm-optimize <goal>`/);

    const r5Dup = await bridge.handleIncomingEvent(groupEvt);
    assert.equal(r5Dup.reason, "duplicate_message");
    assert.equal(lark.calls.sendCard.length, 1);

    // Newly created Feishu `post` (rich-text) messages often have update_time ~100ms after
    // create_time due to server-side normalization and must NOT be dropped as `message_edit`.
    const rPostFresh = await bridge.handleIncomingEvent({
      message_id: "om_6_post_fresh",
      chat_id: "oc_dm1",
      chat_type: "p2p",
      sender_id: "ou_allowed1",
      sender_type: "user",
      message_type: "post",
      content: "/help",
      create_time: "1796838988945",
      update_time: "1796838989047",
    });
    assert.equal(rPostFresh.handled, true);
    assert.equal(rPostFresh.command, "help");
    assert.equal(lark.calls.sendCard.length, 2);

    // A genuinely edited `post` message (>= 5s later) is still filtered as `message_edit`.
    const rPostEdited = await bridge.handleIncomingEvent({
      message_id: "om_7_post_edited",
      chat_id: "oc_dm1",
      chat_type: "p2p",
      sender_id: "ou_allowed1",
      sender_type: "user",
      message_type: "post",
      content: "/help",
      create_time: "1796838988945",
      update_time: "1796838995000",
    });
    assert.equal(rPostEdited.reason, "message_edit");
    assert.equal(lark.calls.sendCard.length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("FeishuBridge full flow: /new -> board streaming -> overflow follow-up -> depth-1 queue -> /resume -> /stop", async () => {
  const root = mkdtempSync(join(tmpdir(), "feishu-e2e-flow-"));
  const agyHome = join(root, "agy");
  const lark = createFakeLark({ failPatchOnce: true });
  const cid = "aaaaaaaa-1111-2222-3333-444444444444";

  const oldCid = "bbbbbbbb-1111-2222-3333-444444444444";
  mkdirSync(join(agyHome, "conversations"), { recursive: true });
  writeFileSync(join(agyHome, "conversations", `${oldCid}.db`), "db");
  mkdirSync(join(agyHome, "brain", oldCid, ".system_generated", "swarm"), { recursive: true });
  writeFileSync(
    join(agyHome, "brain", oldCid, ".system_generated", "swarm", "members.json"),
    JSON.stringify({ title: "Billing Migration", members: {} })
  );

  const runCalls = [];
  let releaseSecondTurn = null;

  const fakeRunAgy = async (opts) => {
    runCalls.push(opts);
    const callIdx = runCalls.length;
    const activeCid = opts.conversationId || cid;
    // Verify AGY_HOME is propagated to agy subprocess!
    assert.equal(opts.env.AGY_HOME, agyHome);
    opts.onInit?.({ conversationId: activeCid, cwd: opts.cwd, permissionMode: "auto", tools: [] });

    if (callIdx === 1) {
      const swarmDir = join(agyHome, "brain", activeCid, ".system_generated", "swarm");
      mkdirSync(swarmDir, { recursive: true });
      writeFileSync(
        join(swarmDir, "members.json"),
        JSON.stringify({
          title: "Auth Overhaul",
          members: {
            coordinator: { role: "coordinator", phase: "RUNNING", wake_mode: "working", model: "gemini" },
            "codex-worker": { role: "worker", phase: "RUNNING", wake_mode: "working", model: "gpt-6.2-sol" },
          },
        })
      );
      writeFileSync(
        join(swarmDir, "board.jsonl"),
        JSON.stringify({ seq: 1, agent: "coordinator", kind: "brief", text: "@codex-worker build auth" }) +
          "\n" +
          JSON.stringify({ seq: 2, agent: "codex-worker", text: "@verifier [done] Auth implemented" }) +
          "\n"
      );
      // Trigger permissionPrompt then clear it on next non-permission step
      opts.onPermissionRequest?.({ step_type: "ask_permission", text_delta: "Allow edit?" });
      opts.onStepUpdate?.({ step_type: "agent_response", text_delta: "continuing" }, { isPermissionStep: false });
      await sleep(220);
      // Return 7200 bytes (between 7000 and 7500!) to verify aligned overflow threshold + UTF-8 truncation
      return {
        conversationId: activeCid,
        status: "SUCCESS",
        aborted: false,
        response: "中文报告".repeat(600), // 7200 UTF-8 bytes
        durationSeconds: 3.1,
        usage: { total_tokens: 1500 },
      };
    }

    if (callIdx === 2) {
      return await new Promise((resolve) => {
        const onAbort = () => {
          resolve({
            conversationId: activeCid,
            status: "STOPPED",
            aborted: true,
            response: "Partial output before stop",
            durationSeconds: 1.0,
          });
        };
        opts.signal?.addEventListener("abort", onAbort, { once: true });
        releaseSecondTurn = () => {
          opts.signal?.removeEventListener("abort", onAbort);
          resolve({
            conversationId: activeCid,
            status: "SUCCESS",
            aborted: false,
            response: "Refined auth tests!",
            durationSeconds: 2.0,
          });
        };
      });
    }

    return {
      conversationId: activeCid,
      status: "SUCCESS",
      aborted: false,
      response: `Resumed reply for ${activeCid.slice(0, 8)}`,
      durationSeconds: 1.5,
    };
  };

  const cfg = loadConfig({
    env: {
      FEISHU_ALLOWED_OPEN_IDS: "ou_dev1",
      FEISHU_STATE_DIR: join(root, "state"),
      AGY_HOME: agyHome,
      FEISHU_BOARD_POLL_MS: "100",
      FEISHU_CARD_PATCH_INTERVAL_MS: "500",
    },
    cwd: root,
    homeDir: root,
  });

  const bridge = new FeishuBridge(cfg, {
    larkClient: lark,
    runAgyTurnImpl: fakeRunAgy,
    includeCliTitles: false,
    logger: () => {},
  });

  const sendMsg = (id, content, extra = {}) =>
    bridge.handleIncomingEvent({
      message_id: id,
      chat_id: "oc_dm1",
      chat_type: "p2p",
      sender_id: "ou_dev1",
      sender_type: "user",
      message_type: "text",
      content,
      ...extra,
    });

  try {
    await sendMsg("om_hi", "hi");
    assert.equal(runCalls.length, 0);

    await sendMsg("om_arm", "/new");
    await sendMsg("om_task1", "Refactor auth module");
    assert.equal(runCalls.length, 1);
    assert.equal(runCalls[0].prompt, "/all-in-1-swarm Refactor auth module");

    await sendMsg("om_q1", "Also add unit tests");
    await sendMsg("om_q2", "Third message while queue full");
    assert.ok(lark.calls.sendCard.some((c) => JSON.stringify(c.card).includes("Queue Full")));

    const deadline = Date.now() + 3000;
    while (runCalls.length < 2 && Date.now() < deadline) {
      await sleep(40);
    }
    assert.equal(runCalls.length, 2);
    assert.equal(runCalls[1].conversationId, cid);
    assert.equal(runCalls[1].prompt, "Also add unit tests");

    // 7200-byte response triggered follow-up markdown message (no 7000-7500 silent gap!)
    assert.equal(lark.calls.sendMarkdown.length, 1);

    assert.equal(lark.calls.replyCard.length, 1);
    assert.equal(lark.calls.replyCard[0].replyInThread, true);
    assert.ok(JSON.stringify(lark.calls.replyCard[0].card).includes("@codex-worker"));
    assert.ok(lark.calls.patchCard.length >= 1);

    await sendMsg("om_res_busy", "/resume 1");
    assert.ok(lark.calls.sendCard.some((c) => JSON.stringify(c.card).includes("Session Busy")));

    await sendMsg("om_stop", "/stop");
    const stopDeadline = Date.now() + 2000;
    while (bridge.activeRuns.size > 0 && Date.now() < stopDeadline) {
      await sleep(30);
    }
    assert.equal(bridge.activeRuns.size, 0);

    await sendMsg("om_list", "/resume");
    const pickerCardCall = lark.calls.sendCard[lark.calls.sendCard.length - 1];
    assert.ok(JSON.stringify(pickerCardCall.card).includes("Billing Migration"));

    await sendMsg("om_pick", `/resume ${oldCid.slice(0, 8)}`);
    await sendMsg("om_followup", "Optimize billing queries");
    assert.equal(runCalls.length, 3);
    assert.equal(runCalls[2].conversationId, oldCid);
    assert.equal(runCalls[2].prompt, "Optimize billing queries");
  } finally {
    releaseSecondTurn?.();
    await bridge.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("FeishuBridge isolates group /resume privacy, locks concurrent conversationId, and continues post-turn watching", async () => {
  const root = mkdtempSync(join(tmpdir(), "feishu-e2e-iso-"));
  const agyHome = join(root, "agy");
  const lark = createFakeLark();
  const dmCid = "dddddddd-1111-2222-3333-444444444444";

  mkdirSync(join(agyHome, "conversations"), { recursive: true });
  writeFileSync(join(agyHome, "conversations", `${dmCid}.db`), "db");

  const cfg = loadConfig({
    env: {
      FEISHU_ALLOWED_OPEN_IDS: "ou_dev1,ou_dev2",
      FEISHU_ALLOWED_CHAT_IDS: "oc_dm1,oc_dm2,oc_grp1",
      FEISHU_ALLOW_GROUPS: "true",
      FEISHU_BOT_OPEN_ID: "ou_bot999",
      FEISHU_STATE_DIR: join(root, "state"),
      AGY_HOME: agyHome,
      FEISHU_BOARD_POLL_MS: "60",
      FEISHU_POST_TURN_WATCH_MS: "5000",
    },
    cwd: root,
    homeDir: root,
  });

  let releaseHold = null;
  let runCount = 0;

  const bridge = new FeishuBridge(cfg, {
    larkClient: lark,
    includeCliTitles: false,
    logger: () => {},
    runAgyTurnImpl: async (opts) => {
      runCount += 1;
      const cid = opts.conversationId || dmCid;
      opts.onInit?.({ conversationId: cid, cwd: opts.cwd });
      if (runCount === 1) {
        // Leave a non-coordinator worker active when print turn finishes -> triggers post-turn watcher!
        const swarmDir = join(agyHome, "brain", cid, ".system_generated", "swarm");
        mkdirSync(swarmDir, { recursive: true });
        writeFileSync(
          join(swarmDir, "members.json"),
          JSON.stringify({
            title: "Secret DM Project",
            members: {
              coordinator: { role: "coordinator", phase: "IDLE", wake_mode: "mentions" },
              "glm-worker": { role: "worker", phase: "RUNNING", wake_mode: "working" },
            },
          })
        );
        return { conversationId: cid, status: "SUCCESS", aborted: false, response: "Workers launched", durationSeconds: 1 };
      }
      // Second run holds open to test conversation-level lock
      return await new Promise((resolve) => {
        releaseHold = () =>
          resolve({ conversationId: cid, status: "SUCCESS", aborted: false, response: "Done", durationSeconds: 1 });
      });
    },
  });

  try {
    // 1. DM user launches Secret DM Project (post-turn watcher stays alive!)
    await bridge.handleIncomingEvent({
      message_id: "om_iso_1",
      chat_id: "oc_dm1",
      chat_type: "p2p",
      sender_id: "ou_dev1",
      sender_type: "user",
      message_type: "text",
      content: "/new Secret DM task",
    });
    const wait1 = Date.now() + 2000;
    while (bridge.activeRuns.size > 0 && Date.now() < wait1) await sleep(30);
    assert.ok(bridge.postTurnWatchers.has(dmCid), "post-turn watcher should remain active while worker runs");

    // Append a worker [done] post AFTER the print turn ended — post-turn watcher must stream it!
    const swarmDir = join(agyHome, "brain", dmCid, ".system_generated", "swarm");
    appendFileSync(
      join(swarmDir, "board.jsonl"),
      JSON.stringify({ seq: 1, agent: "glm-worker", text: "[done] Background worker finished" }) + "\n"
    );
    const waitPost = Date.now() + 2000;
    while (lark.calls.replyCard.length === 0 && Date.now() < waitPost) await sleep(40);
    assert.equal(lark.calls.replyCard.length, 1);
    assert.ok(JSON.stringify(lark.calls.replyCard[0].card).includes("Background worker finished"));

    // 2. Group chat `/resume` MUST NOT see DM's Secret DM Project!
    await bridge.handleIncomingEvent({
      message_id: "om_iso_2",
      chat_id: "oc_grp1",
      chat_type: "group",
      sender_id: "ou_dev1",
      sender_type: "user",
      message_type: "text",
      content: "@_user_1 /resume",
      mentions: [{ id: "ou_bot999", key: "@_user_1", name: "Bot" }],
    });
    const grpPicker = lark.calls.sendCard[lark.calls.sendCard.length - 1];
    assert.equal(JSON.stringify(grpPicker.card).includes("Secret DM Project"), false);

    // 3. Another DM user ALSO cannot see ou_dev1's owned session via `/resume <prefix>`
    await bridge.handleIncomingEvent({
      message_id: "om_iso_3",
      chat_id: "oc_dm2",
      chat_type: "p2p",
      sender_id: "ou_dev2",
      sender_type: "user",
      message_type: "text",
      content: `/resume ${dmCid.slice(0, 8)}`,
    });
    const dev2Resp = lark.calls.sendCard[lark.calls.sendCard.length - 1];
    assert.ok(JSON.stringify(dev2Resp.card).includes("Session Not Found"));
  } finally {
    releaseHold?.();
    await bridge.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("FeishuBridge degrades gracefully when chat rejects threaded replies", async () => {
  const root = mkdtempSync(join(tmpdir(), "feishu-e2e-thread-"));
  const agyHome = join(root, "agy");
  const lark = createFakeLark({ failThread: true });
  const cid = "cccccccc-1111-2222-3333-444444444444";

  const cfg = loadConfig({
    env: {
      FEISHU_ALLOWED_OPEN_IDS: "ou_dev1",
      FEISHU_STATE_DIR: join(root, "state"),
      AGY_HOME: agyHome,
      FEISHU_BOARD_POLL_MS: "80",
    },
    cwd: root,
    homeDir: root,
  });

  const bridge = new FeishuBridge(cfg, {
    larkClient: lark,
    includeCliTitles: false,
    logger: () => {},
    runAgyTurnImpl: async (opts) => {
      opts.onInit?.({ conversationId: cid, cwd: opts.cwd });
      const swarmDir = join(agyHome, "brain", cid, ".system_generated", "swarm");
      mkdirSync(swarmDir, { recursive: true });
      writeFileSync(
        join(swarmDir, "board.jsonl"),
        JSON.stringify({ seq: 1, agent: "glm-worker", text: "[done] Ready" }) + "\n"
      );
      await sleep(200);
      return { conversationId: cid, status: "SUCCESS", response: "OK", durationSeconds: 1 };
    },
  });

  try {
    await bridge.handleIncomingEvent({
      message_id: "om_t1",
      chat_id: "oc_dm1",
      chat_type: "p2p",
      sender_id: "ou_dev1",
      sender_type: "user",
      message_type: "text",
      content: "/new Test thread fallback",
    });
    const deadline = Date.now() + 2000;
    while (bridge.activeRuns.size > 0 && Date.now() < deadline) {
      await sleep(30);
    }
    assert.equal(bridge.state.getChatMeta("oc_dm1").threadSupported, false);
    assert.ok(lark.calls.sendCard.some((c) => JSON.stringify(c.card).includes("@glm-worker")));
  } finally {
    await bridge.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("FeishuBridge cancels queued /new when /stop arrives immediately and prevents concurrent DM /resume race", async () => {
  const root = mkdtempSync(join(tmpdir(), "feishu-e2e-race-"));
  const agyHome = join(root, "agy");
  const unownedCid = "eeeeeeee-1111-2222-3333-444444444444";
  mkdirSync(join(agyHome, "conversations"), { recursive: true });
  writeFileSync(join(agyHome, "conversations", `${unownedCid}.db`), "db");

  let agySpawnCount = 0;
  let releaseSlowStatusCard = null;
  let statusCardCount = 0;
  const sentCards = [];

  const slowLark = {
    async sendCard(opts) {
      sentCards.push(opts);
      if (JSON.stringify(opts.card).includes("No Active Session")) {
        statusCardCount += 1;
        await new Promise((r) => {
          releaseSlowStatusCard = r;
        });
      }
      return { messageId: `om_c_${sentCards.length}` };
    },
    async replyCard() {
      return { messageId: "om_r_1" };
    },
    async patchCard() {
      return { ok: true };
    },
    async sendMarkdown() {
      return { messageId: "om_m_1" };
    },
  };

  const cfg = loadConfig({
    env: {
      FEISHU_ALLOWED_OPEN_IDS: "ou_dev1,ou_dev2",
      FEISHU_STATE_DIR: join(root, "state"),
      AGY_HOME: agyHome,
    },
    cwd: root,
    homeDir: root,
  });

  const bridge = new FeishuBridge(cfg, {
    larkClient: slowLark,
    includeCliTitles: false,
    logger: () => {},
    runAgyTurnImpl: async () => {
      agySpawnCount += 1;
      return { conversationId: unownedCid, status: "SUCCESS", response: "ok", durationSeconds: 1 };
    },
  });

  try {
    // 1. Block scopeChains with a slow `/status`, enqueue `/new task`, then immediately send `/stop`!
    const pStatus = bridge.handleIncomingEvent({
      message_id: "om_r_status",
      chat_id: "oc_dm1",
      chat_type: "p2p",
      sender_id: "ou_dev1",
      sender_type: "user",
      message_type: "text",
      content: "/status",
    });
    while (statusCardCount === 0) await sleep(10);

    const pNew = bridge.handleIncomingEvent({
      message_id: "om_r_new",
      chat_id: "oc_dm1",
      chat_type: "p2p",
      sender_id: "ou_dev1",
      sender_type: "user",
      message_type: "text",
      content: "/new Never spawn this",
    });

    await bridge.handleIncomingEvent({
      message_id: "om_r_stop",
      chat_id: "oc_dm1",
      chat_type: "p2p",
      sender_id: "ou_dev1",
      sender_type: "user",
      message_type: "text",
      content: "/stop",
    });

    releaseSlowStatusCard?.();
    await Promise.all([pStatus, pNew]);

    assert.equal(agySpawnCount, 0, "queued /new must be cancelled by /stop before spawning agy");
    assert.ok(
      sentCards.some((c) => JSON.stringify(c.card).includes("Cancelled Pending Operation")),
      "/stop must acknowledge cancelling pending launch instead of Nothing Running"
    );

    // 2. Concurrent `/resume <prefix>` from two different DMs on an unowned local DB:
    //    exactly ONE claims it; the second gets rejected as not accessible!
    await Promise.all([
      bridge.handleIncomingEvent({
        message_id: "om_race_a",
        chat_id: "oc_dm1",
        chat_type: "p2p",
        sender_id: "ou_dev1",
        sender_type: "user",
        message_type: "text",
        content: `/resume ${unownedCid.slice(0, 8)}`,
      }),
      bridge.handleIncomingEvent({
        message_id: "om_race_b",
        chat_id: "oc_dm2",
        chat_type: "p2p",
        sender_id: "ou_dev2",
        sender_type: "user",
        message_type: "text",
        content: `/resume ${unownedCid.slice(0, 8)}`,
      }),
    ]);

    const resumedCards = sentCards.filter((c) => JSON.stringify(c.card).includes("Session attached"));
    const deniedCards = sentCards.filter(
      (c) =>
        JSON.stringify(c.card).includes("Session Not Accessible") ||
        JSON.stringify(c.card).includes("Session Not Found")
    );
    assert.equal(resumedCards.length, 1, "exactly one DM should claim the unowned session");
    assert.equal(deniedCards.length, 1, "the losing DM must be denied");

    // 3. Bare `/new` followed by `/stop` MUST disarm the scope so next plain text does NOT launch agy!
    await bridge.handleIncomingEvent({
      message_id: "om_arm_1",
      chat_id: "oc_dm2",
      chat_type: "p2p",
      sender_id: "ou_dev2",
      sender_type: "user",
      message_type: "text",
      content: "/new",
    });
    await bridge.handleIncomingEvent({
      message_id: "om_arm_stop",
      chat_id: "oc_dm2",
      chat_type: "p2p",
      sender_id: "ou_dev2",
      sender_type: "user",
      message_type: "text",
      content: "/stop",
    });
    await bridge.handleIncomingEvent({
      message_id: "om_arm_after",
      chat_id: "oc_dm2",
      chat_type: "p2p",
      sender_id: "ou_dev2",
      sender_type: "user",
      message_type: "text",
      content: "this must not launch agy",
    });
    assert.equal(agySpawnCount, 0, "/stop must disarm bare /new so subsequent text does not launch agy");
  } finally {
    await bridge.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("FeishuBridge reuses deterministic worker idempotency-key on retry and rejects queueing while stopping", async () => {
  const root = mkdtempSync(join(tmpdir(), "feishu-e2e-idem-"));
  const agyHome = join(root, "agy");
  const cid = "ffffffff-1111-2222-3333-444444444444";
  const replyKeys = [];
  const sentCards = [];
  let failReplyFirst = true;
  let releaseAbortFinish = null;

  const customLark = {
    async sendCard(opts) {
      sentCards.push(opts);
      return { messageId: `om_sc_${sentCards.length}` };
    },
    async replyCard(opts) {
      replyKeys.push(opts.idempotencyKey);
      if (failReplyFirst) {
        failReplyFirst = false;
        throw new Error("lark-cli timed out after 20000ms");
      }
      return { messageId: "om_rc_ok" };
    },
    async patchCard() {
      return { ok: true };
    },
    async sendMarkdown() {
      return { messageId: "om_md_1" };
    },
  };

  const cfg = loadConfig({
    env: {
      FEISHU_ALLOWED_OPEN_IDS: "ou_dev1",
      FEISHU_STATE_DIR: join(root, "state"),
      AGY_HOME: agyHome,
      FEISHU_BOARD_POLL_MS: "50",
    },
    cwd: root,
    homeDir: root,
  });

  const bridge = new FeishuBridge(cfg, {
    larkClient: customLark,
    includeCliTitles: false,
    logger: () => {},
    runAgyTurnImpl: async (opts) => {
      opts.onInit?.({ conversationId: cid, cwd: opts.cwd });
      const swarmDir = join(agyHome, "brain", cid, ".system_generated", "swarm");
      mkdirSync(swarmDir, { recursive: true });
      writeFileSync(
        join(swarmDir, "board.jsonl"),
        JSON.stringify({ seq: 7, agent: "codex-worker", text: "[done] Deterministic key test" }) + "\n"
      );
      return await new Promise((resolve) => {
        opts.signal?.addEventListener(
          "abort",
          () => {
            releaseAbortFinish = () =>
              resolve({ conversationId: cid, status: "STOPPED", aborted: true, response: "", durationSeconds: 1 });
          },
          { once: true }
        );
      });
    },
  });

  try {
    await bridge.handleIncomingEvent({
      message_id: "om_id_1",
      chat_id: "oc_dm1",
      chat_type: "p2p",
      sender_id: "ou_dev1",
      sender_type: "user",
      message_type: "text",
      content: "/new Idempotency test",
    });

    // Wait for first reply attempt (fails) AND retry attempt (succeeds with IDENTICAL idempotencyKey!)
    const deadline = Date.now() + 2500;
    while (replyKeys.length < 2 && Date.now() < deadline) await sleep(30);
    assert.ok(replyKeys.length >= 2, "expected watcher to retry failed worker card");
    assert.equal(replyKeys[0], replyKeys[1], "retry must reuse deterministic idempotency-key");

    // Send /stop (turn stays in stopping state until releaseAbortFinish), then write a new board entry
    // DURING the stopping window — in-run watcher must already be aborted so seq 8 is NEVER delivered!
    const repliesBeforeStop = replyKeys.length;
    await bridge.handleIncomingEvent({
      message_id: "om_id_stop",
      chat_id: "oc_dm1",
      chat_type: "p2p",
      sender_id: "ou_dev1",
      sender_type: "user",
      message_type: "text",
      content: "/stop",
    });
    appendFileSync(
      join(agyHome, "brain", cid, ".system_generated", "swarm", "board.jsonl"),
      JSON.stringify({ seq: 8, agent: "codex-worker", text: "[done] Must not send after /stop" }) + "\n"
    );
    await sleep(160);
    assert.equal(replyKeys.length, repliesBeforeStop, "no worker cards may deliver after /stop");

    await bridge.handleIncomingEvent({
      message_id: "om_id_during_stop",
      chat_id: "oc_dm1",
      chat_type: "p2p",
      sender_id: "ou_dev1",
      sender_type: "user",
      message_type: "text",
      content: "message during stop window",
    });
    assert.ok(
      sentCards.some((c) => JSON.stringify(c.card).includes("Stopping Previous Turn")),
      "message during stopping window must not be silently queued"
    );

    // Priority /stop (ingestSeq 10) cancels an earlier `/new` (ingestSeq 5) that arrived later!
    await bridge.handleIncomingEvent(
      {
        message_id: "om_prio_stop",
        chat_id: "oc_dm1",
        chat_type: "p2p",
        sender_id: "ou_dev1",
        sender_type: "user",
        message_type: "text",
        content: "/stop",
      },
      { ingestSeq: 10 }
    );
    const lateNewRes = await bridge.handleIncomingEvent(
      {
        message_id: "om_stale_new",
        chat_id: "oc_dm1",
        chat_type: "p2p",
        sender_id: "ou_dev1",
        sender_type: "user",
        message_type: "text",
        content: "/new Stale queued new",
      },
      { ingestSeq: 5 }
    );
    assert.equal(lateNewRes.command, "cancelled_by_stop");

    releaseAbortFinish?.();
    const waitDone = Date.now() + 2000;
    while (bridge.activeRuns.size > 0 && Date.now() < waitDone) await sleep(30);
    // Stopped turn must NEVER start a post-turn watcher!
    assert.equal(bridge.postTurnWatchers.size, 0);
  } finally {
    releaseAbortFinish?.();
    await bridge.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("FeishuBridge supports all-digit UUID prefix and prevents DM B claiming DM A's pre-init /new DB", async () => {
  const root = mkdtempSync(join(tmpdir(), "feishu-e2e-digit-"));
  const agyHome = join(root, "agy");
  const digitCid = "12345678-1111-2222-3333-444444444444";
  const freshCid = "99999999-1111-2222-3333-444444444444";
  mkdirSync(join(agyHome, "conversations"), { recursive: true });
  writeFileSync(join(agyHome, "conversations", `${digitCid}.db`), "db");

  const lark = createFakeLark();
  let releaseInit = null;
  let agyStarted = false;

  const cfg = loadConfig({
    env: {
      FEISHU_ALLOWED_OPEN_IDS: "ou_dev1,ou_dev2",
      FEISHU_STATE_DIR: join(root, "state"),
      AGY_HOME: agyHome,
    },
    cwd: root,
    homeDir: root,
  });

  const bridge = new FeishuBridge(cfg, {
    larkClient: lark,
    includeCliTitles: false,
    logger: () => {},
    runAgyTurnImpl: async (opts) => {
      agyStarted = true;
      // Simulate agy creating its new .db BEFORE emitting `init`!
      writeFileSync(join(agyHome, "conversations", `${freshCid}.db`), "fresh-db");
      await new Promise((r) => {
        releaseInit = r;
      });
      opts.onInit?.({ conversationId: freshCid, cwd: opts.cwd });
      return { conversationId: freshCid, status: "SUCCESS", response: "ok", durationSeconds: 1 };
    },
  });

  try {
    // 1. All-digit UUID prefix (`12345678`) matches by prefix, NOT numbered picker!
    await bridge.handleIncomingEvent({
      message_id: "om_d_1",
      chat_id: "oc_dm2",
      chat_type: "p2p",
      sender_id: "ou_dev2",
      sender_type: "user",
      message_type: "text",
      content: "/resume 12345678",
    });
    assert.ok(
      JSON.stringify(lark.calls.sendCard[lark.calls.sendCard.length - 1].card).includes("12345678"),
      "all-digit 8-char UUID prefix should resume directly"
    );

    // 2. DM A starts `/new` (creates freshCid.db before `onInit`) — DM B must NOT be able to claim it!
    await bridge.handleIncomingEvent({
      message_id: "om_d_2",
      chat_id: "oc_dm1",
      chat_type: "p2p",
      sender_id: "ou_dev1",
      sender_type: "user",
      message_type: "text",
      content: "/new Fresh private task",
    });
    const waitStart = Date.now() + 2000;
    while (!agyStarted && Date.now() < waitStart) await sleep(20);

    await bridge.handleIncomingEvent({
      message_id: "om_d_3",
      chat_id: "oc_dm2",
      chat_type: "p2p",
      sender_id: "ou_dev2",
      sender_type: "user",
      message_type: "text",
      content: `/resume ${freshCid.slice(0, 8)}`,
    });
    const dmBCard = JSON.stringify(lark.calls.sendCard[lark.calls.sendCard.length - 1].card);
    assert.ok(
      dmBCard.includes("Session Not Found") || dmBCard.includes("Session Not Accessible"),
      "DM B must not claim DM A's fresh pre-init DB"
    );

    releaseInit?.();
    const waitEnd = Date.now() + 2000;
    while (bridge.activeRuns.size > 0 && Date.now() < waitEnd) await sleep(20);
    assert.equal(bridge.state.getSession(freshCid)?.ownerScopeKey, "default:oc_dm1:ou_dev1");
  } finally {
    releaseInit?.();
    await bridge.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("FeishuBridge surfaces TIMEOUT clearly on final card and /status instead of marking session idle", async () => {
  const root = mkdtempSync(join(tmpdir(), "feishu-e2e-timeout-"));
  const agyHome = join(root, "agy");
  const cid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  mkdirSync(join(agyHome, "conversations"), { recursive: true });
  const lark = createFakeLark();

  const cfg = loadConfig({
    env: {
      FEISHU_ALLOWED_OPEN_IDS: "ou_dev1",
      FEISHU_STATE_DIR: join(root, "state"),
      FEISHU_AGY_PRINT_TIMEOUT: "900s",
      AGY_HOME: agyHome,
    },
    cwd: root,
    homeDir: root,
  });

  const bridge = new FeishuBridge(cfg, {
    larkClient: lark,
    includeCliTitles: false,
    logger: () => {},
    runAgyTurnImpl: async (opts) => {
      opts.onInit?.({ conversationId: cid, cwd: opts.cwd });
      return {
        conversationId: cid,
        status: "TIMEOUT",
        timedOut: true,
        response: "Partial kickoff response",
        error: "print timeout after 900s with the turn still in progress; the response is partial",
        durationSeconds: 900,
      };
    },
  });

  try {
    await bridge.handleIncomingEvent({
      message_id: "om_to_1",
      chat_id: "oc_dm1",
      chat_type: "p2p",
      sender_id: "ou_dev1",
      sender_type: "user",
      message_type: "text",
      content: "/new Long swarm task",
    });
    const waitEnd = Date.now() + 2000;
    while (bridge.activeRuns.size > 0 && Date.now() < waitEnd) await sleep(20);

    assert.equal(bridge.state.getSession(cid)?.status, "timeout");
    const finalCard = lark.calls.sendCard[lark.calls.sendCard.length - 1].card;
    assert.equal(finalCard.header.template, "orange");
    const finalJson = JSON.stringify(finalCard);
    assert.ok(finalJson.includes("TIMED OUT"));
    assert.ok(finalJson.includes("FEISHU_AGY_PRINT_TIMEOUT=0s"));

    await bridge.handleIncomingEvent({
      message_id: "om_to_2",
      chat_id: "oc_dm1",
      chat_type: "p2p",
      sender_id: "ou_dev1",
      sender_type: "user",
      message_type: "text",
      content: "/status",
    });
    const statusCard = lark.calls.sendCard[lark.calls.sendCard.length - 1].card;
    assert.equal(statusCard.header.template, "orange");
    assert.ok(JSON.stringify(statusCard).includes("TIMED OUT"));
  } finally {
    await bridge.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("FeishuBridge /model switches coordinator model and effort per chat, clears stale effort on variant slugs, and resets to .env default", async () => {
  const root = mkdtempSync(join(tmpdir(), "feishu-e2e-model-"));
  const agyHome = join(root, "agy");
  const cid = "77777777-1111-2222-3333-444444444444";
  mkdirSync(join(agyHome, "conversations"), { recursive: true });

  const lark = createFakeLark();
  const seenSpawns = [];

  const cfg = loadConfig({
    env: {
      FEISHU_ALLOWED_OPEN_IDS: "ou_dev1",
      FEISHU_STATE_DIR: join(root, "state"),
      FEISHU_AGY_MODEL: "gemini-4-neon-high",
      FEISHU_AGY_EFFORT: "high",
      AGY_HOME: agyHome,
    },
    cwd: root,
    homeDir: root,
  });

  const bridge = new FeishuBridge(cfg, {
    larkClient: lark,
    includeCliTitles: false,
    logger: () => {},
    runAgyTurnImpl: async (opts) => {
      seenSpawns.push({ model: opts.model, effort: opts.effort });
      opts.onInit?.({ conversationId: cid, cwd: opts.cwd });
      return { conversationId: cid, status: "SUCCESS", response: "ok", durationSeconds: 1 };
    },
  });

  const waitIdle = async () => {
    const end = Date.now() + 2000;
    while (bridge.activeRuns.size > 0 && Date.now() < end) await sleep(20);
  };

  try {
    // 1. Switch to gemini-4-hydrogen medium
    await bridge.handleIncomingEvent({
      message_id: "om_m1",
      chat_id: "oc_dm1",
      chat_type: "p2p",
      sender_id: "ou_dev1",
      sender_type: "user",
      message_type: "text",
      content: "/model gemini-4-hydrogen medium",
    });
    assert.ok(JSON.stringify(lark.calls.sendCard.at(-1).card).includes("gemini-4-hydrogen"));
    assert.ok(JSON.stringify(lark.calls.sendCard.at(-1).card).includes("medium"));

    await bridge.handleIncomingEvent({
      message_id: "om_m2",
      chat_id: "oc_dm1",
      chat_type: "p2p",
      sender_id: "ou_dev1",
      sender_type: "user",
      message_type: "text",
      content: "/new First task",
    });
    await waitIdle();
    assert.deepEqual(seenSpawns.at(-1), { model: "gemini-4-hydrogen", effort: "medium" });

    // 2. Switch to full variant slug `gemini-4-hydrogen-low` — clears stale `effort: "medium"`
    await bridge.handleIncomingEvent({
      message_id: "om_m3",
      chat_id: "oc_dm1",
      chat_type: "p2p",
      sender_id: "ou_dev1",
      sender_type: "user",
      message_type: "text",
      content: "/模型 gemini-4-hydrogen-low",
    });
    await bridge.handleIncomingEvent({
      message_id: "om_m4",
      chat_id: "oc_dm1",
      chat_type: "p2p",
      sender_id: "ou_dev1",
      sender_type: "user",
      message_type: "text",
      content: "Follow up on low",
    });
    await waitIdle();
    assert.deepEqual(seenSpawns.at(-1), { model: "gemini-4-hydrogen-low", effort: "" });

    // 3. Effort-only update
    await bridge.handleIncomingEvent({
      message_id: "om_m5",
      chat_id: "oc_dm1",
      chat_type: "p2p",
      sender_id: "ou_dev1",
      sender_type: "user",
      message_type: "text",
      content: "/model --effort xhigh",
    });
    await bridge.handleIncomingEvent({
      message_id: "om_m6",
      chat_id: "oc_dm1",
      chat_type: "p2p",
      sender_id: "ou_dev1",
      sender_type: "user",
      message_type: "text",
      content: "Follow up on xhigh",
    });
    await waitIdle();
    assert.deepEqual(seenSpawns.at(-1), { model: "gemini-4-hydrogen-low", effort: "xhigh" });

    // 4. Reset restores .env default
    await bridge.handleIncomingEvent({
      message_id: "om_m7",
      chat_id: "oc_dm1",
      chat_type: "p2p",
      sender_id: "ou_dev1",
      sender_type: "user",
      message_type: "text",
      content: "/model reset",
    });
    await bridge.handleIncomingEvent({
      message_id: "om_m8",
      chat_id: "oc_dm1",
      chat_type: "p2p",
      sender_id: "ou_dev1",
      sender_type: "user",
      message_type: "text",
      content: "Follow up on default",
    });
    await waitIdle();
    assert.deepEqual(seenSpawns.at(-1), { model: "gemini-4-neon-high", effort: "high" });
  } finally {
    await bridge.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
