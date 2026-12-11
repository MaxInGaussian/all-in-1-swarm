import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  TurnActivityTracker,
  describeToolStep,
  readSafeTaskLogTail,
  redactSecrets,
  stripAnsi,
} from "../lib/activity.mjs";
import { FeishuBridge } from "../lib/bridge.mjs";
import { buildDashboardCard, measurePatchEnvelopeBytes } from "../lib/cards.mjs";
import { loadConfig } from "../lib/config.mjs";

function makeFakeLark() {
  let msgSeq = 0;
  const sentCards = [];
  const patchedCards = [];
  return {
    sentCards,
    patchedCards,
    async sendCard({ chatId, card }) {
      msgSeq += 1;
      const messageId = `om_card_${msgSeq}`;
      sentCards.push({ messageId, chatId, card });
      return { ok: true, messageId };
    },
    async patchCard({ messageId, card }) {
      patchedCards.push({ messageId, card });
      return { ok: true };
    },
    async replyCard({ messageId, card }) {
      msgSeq += 1;
      const id = `om_reply_${msgSeq}`;
      sentCards.push({ messageId: id, replyTo: messageId, card });
      return { ok: true, messageId: id };
    },
    async sendMarkdown({ chatId, text }) {
      msgSeq += 1;
      return { ok: true, messageId: `om_md_${msgSeq}`, chatId, text };
    },
    async replyMarkdown({ messageId, text }) {
      msgSeq += 1;
      return { ok: true, messageId: `om_rmd_${msgSeq}`, replyTo: messageId, text };
    },
  };
}

test("describeToolStep formats Antigravity-App-style lines and redacts secrets", () => {
  const read = describeToolStep({
    tool_name: "read_file",
    tool_info: {
      parameters: {
        Path: "/home/alice/secret-dir/live_progress.log",
        StartLine: 1,
        EndLine: 5,
      },
    },
  });
  assert.equal(read.category, "read");
  assert.equal(read.activeText, "Analyzing live_progress.log #L1-5");
  assert.equal(read.doneText, "Analyzed live_progress.log #L1-5");

  const cmdWithSummary = describeToolStep({
    tool_name: "run_command",
    tool_info: {
      parameters: {
        CommandLine: "ps aux && ls",
        toolSummary: "Check processes, CLI logs, swarm board, and evolve state",
      },
    },
  });
  assert.equal(cmdWithSummary.category, "command");
  assert.equal(
    cmdWithSummary.activeText,
    "Running check processes, CLI logs, swarm board, and evolve state"
  );
  assert.equal(
    cmdWithSummary.doneText,
    "Ran check processes, CLI logs, swarm board, and evolve state"
  );

  const fakeProjKey = ["sk", "proj", "1234567890abcdef"].join("-");
  const cmdSecret = describeToolStep({
    tool_name: "run_command",
    tool_info: {
      parameters: {
        CommandLine: `OPENAI_API_KEY=${fakeProjKey} curl -H 'Authorization: Bearer tok_supersecret99' https://user:pass@api.example.com`,
      },
    },
  });
  assert.doesNotMatch(cmdSecret.doneText, new RegExp(fakeProjKey));
  assert.doesNotMatch(cmdSecret.doneText, /tok_supersecret99/);
  assert.doesNotMatch(cmdSecret.doneText, /user:pass@/);
  assert.match(cmdSecret.doneText, /\[REDACTED\]/);

  const cmdChainedEvolve = describeToolStep({
    tool_name: "run_command",
    tool_info: {
      parameters: {
        CommandLine:
          "git -C /Users/zhuofan/Projects/hdw-v2-baseline add config/stage_pipeline.json && " +
          'git -C /Users/zhuofan/Projects/hdw-v2-baseline commit -m "chore: update" && ' +
          "python3 - <<'PY'\nimport json\nprint('ok')\nPY\n" +
          "rm -rf /Users/zhuofan/.local/share/all-in-1-swarm/evolve/31f152f5 && " +
          "all-in-1-swarm-evolve init --repo /Users/zhuofan/Projects/hdw-v2-baseline --run evo-1",
      },
    },
  });
  assert.match(cmdChainedEvolve.activeText, /^Running `all-in-1-swarm-evolve init/);

  const cmdChainedWithEcho = describeToolStep({
    tool_name: "run_command",
    tool_info: {
      parameters: {
        CommandLine: "cd /tmp/repo && node --test test/*.mjs && echo 'a && b'",
      },
    },
  });
  assert.equal(cmdChainedWithEcho.activeText, "Running `node --test test/*.mjs`");

  const mcp = describeToolStep({
    tool_name: "call_mcp_tool",
    tool_info: {
      parameters: { ServerName: "codex-bridge_codex", ToolName: "codex_status" },
    },
  });
  assert.equal(mcp.doneText, "Called codex-bridge_codex/codex_status");

  const edit = describeToolStep({
    tool_name: "edit_file",
    tool_info: { parameters: { Path: "/tmp/repo/lib/cards.mjs" } },
  });
  assert.equal(edit.doneText, "Edited cards.mjs");

  const create = describeToolStep({
    tool_name: "write_file",
    tool_info: { parameters: { Path: "/tmp/repo/lib/activity.mjs", Overwrite: false } },
  });
  assert.equal(create.doneText, "Created activity.mjs");

  const swarmAdd = describeToolStep({
    tool_name: "swarm",
    tool_info: { parameters: { action: "add", name: "codex-worker" } },
  });
  assert.equal(swarmAdd.doneText, "Spawned @codex-worker");

  assert.equal(stripAnsi("\x1b[32mspinner\rDone!\x1b[0m"), "Done!");
  assert.equal(redactSecrets("API_KEY=mysecret12345"), "API_KEY=[REDACTED]");
});

test("TurnActivityTracker tracks rolling window, focus/steps, mid-turn notes, and aggregated header", () => {
  let clock = 100_000;
  const tracker = new TurnActivityTracker({
    maxRows: 12,
    now: () => clock,
  });

  tracker.ingestStep({
    step_index: 1,
    step_type: "tool",
    state: "DONE",
    tool_name: "update_focus",
    tool_info: { parameters: { focus: "Inspecting live evolve progress" } },
  });
  tracker.ingestStep({
    step_index: 2,
    step_type: "tool",
    state: "DONE",
    tool_name: "update_steps",
    tool_info: {
      parameters: {
        steps: [
          { title: "Inspect logs", status: "done" },
          { title: "Patch cards", status: "in_progress" },
          { title: "Run tests", status: "pending" },
        ],
      },
    },
  });

  // Add 14 completed steps (exceeds maxRows=12) + 1 active step
  for (let i = 3; i <= 16; i += 1) {
    tracker.ingestStep({
      step_index: i,
      step_type: "tool",
      state: "ACTIVE",
      tool_name: i % 2 === 0 ? "read_file" : "run_command",
      tool_info: {
        parameters:
          i % 2 === 0
            ? { Path: `/repo/file_${i}.mjs`, StartLine: 1, EndLine: 20 }
            : { toolSummary: `Run check ${i}` },
      },
    });
    clock += 600;
    tracker.ingestStep({
      step_index: i,
      step_type: "tool",
      state: "DONE",
      duration_seconds: 0.6,
      tool_name: i % 2 === 0 ? "read_file" : "run_command",
      tool_info: {
        parameters:
          i % 2 === 0
            ? { Path: `/repo/file_${i}.mjs`, StartLine: 1, EndLine: 20 }
            : { toolSummary: `Run check ${i}` },
      },
    });
  }

  // Mid-turn agent_response progress note
  tracker.ingestStep({
    step_index: 17,
    step_type: "agent_response",
    state: "ACTIVE",
    text_delta: "已优化并重启 Round 0 基线 Benchmark",
  });
  tracker.ingestStep({
    step_index: 17,
    step_type: "agent_response",
    state: "DONE",
    text_delta: "。",
  });

  // Currently active MCP call
  tracker.ingestStep({
    step_index: 18,
    step_type: "tool",
    state: "ACTIVE",
    tool_name: "call_mcp_tool",
    tool_info: {
      parameters: { ServerName: "codex-bridge_codex", ToolName: "codex_status" },
    },
  });

  const snap = tracker.getSnapshot({ status: "running", nowMs: clock });
  assert.equal(snap.hasActivity, true);
  assert.equal(snap.expanded, true);
  assert.equal(snap.totalSteps, 16);
  assert.equal(snap.hiddenEarlierCount, 4);
  assert.equal(snap.lines.length, 12);
  assert.equal(snap.headerSummary, "Explored 7 files, ran 7 commands, called 1 MCP tool");
  assert.match(snap.focusLine, /Step 2\/3: Patch cards/);
  assert.match(snap.focusLine, /Inspecting live evolve progress/);
  assert.equal(snap.currentLine, "🔄 Calling codex-bridge_codex/codex_status");
  assert.ok(snap.lines.some((l) => l.includes("💬 已优化并重启 Round 0 基线 Benchmark。")));
  assert.ok(snap.lines.some((l) => l.includes("✓ Analyzed file_16.mjs #L1-20 · 0.6s")));

  // Finalize collapses panel and finishes active step
  clock += 2000;
  tracker.finalize("done");
  const doneSnap = tracker.getSnapshot({ status: "done", nowMs: clock });
  assert.equal(doneSnap.expanded, false);
  assert.equal(doneSnap.currentLine, "");
  assert.ok(doneSnap.lines.some((l) => l.includes("✓ Called codex-bridge_codex/codex_status · 2.0s")));
});

test("TurnActivityTracker tracks background tasks with elapsed timer, safe log tailing, and symlink/traversal guard", () => {
  const dir = mkdtempSync(join(tmpdir(), "activity-bg-"));
  try {
    const cid = "11111111-2222-3333-4444-555555555555";
    const tasksDir = join(dir, "brain", cid, ".system_generated", "tasks");
    mkdirSync(tasksDir, { recursive: true });

    const taskLog = join(tasksDir, "task-166.log");
    writeFileSync(
      taskLog,
      "\x1b[36m[hdw-eval 01:01:47] Stage 1: init\x1b[0m\n[hdw-eval 01:04:04] Stage 2: create-universe API_KEY=secret123456\n-----\n"
    );

    // Outside file & symlink must be rejected by readSafeTaskLogTail
    const outsideFile = join(dir, "outside.log");
    writeFileSync(outsideFile, "TOP SECRET OUTSIDE");
    const symlinkLog = join(tasksDir, "evil.log");
    symlinkSync(outsideFile, symlinkLog);

    assert.equal(readSafeTaskLogTail(outsideFile, { agyHome: dir, conversationId: cid }), "");
    assert.equal(readSafeTaskLogTail(symlinkLog, { agyHome: dir, conversationId: cid }), "");
    const safeTail = readSafeTaskLogTail(taskLog, { agyHome: dir, conversationId: cid });
    assert.match(safeTail, /Stage 2: create-universe API_KEY=\[REDACTED\]/);
    assert.doesNotMatch(safeTail, /secret123456/);

    let clock = 1_000_000;
    const tracker = new TurnActivityTracker({
      agyHome: dir,
      conversationId: cid,
      now: () => clock,
    });

    tracker.ingestStep({
      step_index: 10,
      step_type: "tool",
      state: "ACTIVE",
      tool_name: "run_command",
      tool_info: { parameters: { toolSummary: "Run Round 0 Benchmark" } },
    });
    tracker.ingestStep({
      step_index: 10,
      step_type: "tool",
      state: "DONE",
      tool_name: "run_command",
      tool_info: {
        parameters: { toolSummary: "Run Round 0 Benchmark" },
        output: `Tool is running as a background task with task id: ${cid}/task-166\nTask logs are available at: file://${taskLog}`,
      },
    });

    clock += 85_000; // 1m 25s elapsed
    const bgSnap = tracker.getSnapshot({ status: "running", nowMs: clock });
    assert.match(bgSnap.currentLine, /^⏳ Running round 0 Benchmark \(bg · 1m 25s\) — .*Stage 2: create-universe/);
    assert.ok(bgSnap.lines[0].startsWith("⏳ "));

    // manage_task status DONE transitions bg task to ✓
    tracker.ingestStep({
      step_index: 11,
      step_type: "tool",
      state: "DONE",
      tool_name: "manage_task",
      tool_info: {
        parameters: { Action: "status", TaskId: `${cid}/task-166` },
        output: `Task: ${cid}/task-166\nStatus: DONE\n`,
      },
    });
    const afterDone = tracker.getSnapshot({ status: "running", nowMs: clock });
    assert.ok(afterDone.lines[0].startsWith("✓ Ran round 0 Benchmark"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildDashboardCard renders collapsible_panel and enforces tiny card byte budgets", () => {
  const bigLines = Array.from({ length: 12 }, (_, i) => `✓ Analyzed very_long_filename_${i}.mjs #L1-999 · 1.2s — ${"x".repeat(300)}`);
  const card = buildDashboardCard({
    status: "running",
    title: "Live Test",
    conversationId: "12345678-1234-1234-1234-1234567890ab",
    cwd: "/tmp/demo",
    elapsedSec: 42,
    activity: {
      hasActivity: true,
      headerSummary: "Explored 12 files, ran 3 commands",
      totalSteps: 20,
      hiddenEarlierCount: 8,
      currentLine: "🔄 Running full unit test suite",
      focusLine: "Step 2/3: Running verification",
      lines: bigLines,
      expanded: true,
    },
    maxCardBytes: 2400,
  });

  assert.ok(measurePatchEnvelopeBytes(card) <= 2400);
  const panel = card.body.elements.find((e) => e.tag === "collapsible_panel");
  assert.ok(panel, "expected collapsible_panel in dashboard card");
  assert.equal(panel.expanded, true);
  assert.equal(panel.header.title.content, "**Explored 12 files, ran 3 commands**");

  const collapsed = buildDashboardCard({
    status: "done",
    title: "Live Test",
    conversationId: "12345678-1234-1234-1234-1234567890ab",
    cwd: "/tmp/demo",
    elapsedSec: 50,
    activity: {
      hasActivity: true,
      headerSummary: "Explored 2 files, ran 1 command",
      totalSteps: 3,
      hiddenEarlierCount: 0,
      currentLine: "",
      focusLine: "",
      lines: ["✓ Analyzed live_progress.log #L1-5 · 0.5s"],
      expanded: false,
    },
  });
  const collapsedPanel = collapsed.body.elements.find((e) => e.tag === "collapsible_panel");
  assert.ok(collapsedPanel);
  assert.equal(collapsedPanel.expanded, false);
});

test("loadConfig parses FEISHU_STREAM_STEPS on/off and FeishuBridge patches live activity steps end-to-end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-steps-e2e-"));
  try {
    const repoDir = join(dir, "repo");
    const agyHome = join(dir, "agy-home");
    const stateDir = join(dir, "state");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(agyHome, { recursive: true });

    const cfgDefault = loadConfig({
      env: { FEISHU_ALLOWED_OPEN_IDS: "ou_test_user", FEISHU_DEFAULT_CWD: repoDir },
      envFile: join(dir, "nonexistent.env"),
      cwd: repoDir,
    });
    assert.equal(cfgDefault.streamSteps, true);

    const cfgOff = loadConfig({
      env: {
        FEISHU_ALLOWED_OPEN_IDS: "ou_test_user",
        FEISHU_DEFAULT_CWD: repoDir,
        FEISHU_STREAM_STEPS: "off",
      },
      envFile: join(dir, "nonexistent.env"),
      cwd: repoDir,
    });
    assert.equal(cfgOff.streamSteps, false);

    // E2E with FEISHU_STREAM_STEPS=on
    const fakeLark = makeFakeLark();
    const cid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const config = {
      ...cfgDefault,
      agyHome,
      stateDir,
      cardPatchIntervalMs: 10,
      boardPollIntervalMs: 50,
      postTurnWatchMs: 0,
      autoSwarmPrefix: false,
    };

    const bridge = new FeishuBridge(config, {
      larkClient: fakeLark,
      includeCliTitles: false,
      runAgyTurnImpl: async ({ onInit, onStepUpdate }) => {
        onInit?.({ conversationId: cid });
        onStepUpdate?.({
          conversation_id: cid,
          step_index: 1,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "read_file",
          tool_info: { parameters: { Path: "/repo/live_progress.log", StartLine: 1, EndLine: 5 } },
        });
        await new Promise((r) => setTimeout(r, 25));
        onStepUpdate?.({
          conversation_id: cid,
          step_index: 1,
          state: "DONE",
          duration_seconds: 0.4,
          step_type: "tool",
          tool_name: "read_file",
          tool_info: { parameters: { Path: "/repo/live_progress.log", StartLine: 1, EndLine: 5 } },
        });
        onStepUpdate?.({
          conversation_id: cid,
          step_index: 2,
          state: "DONE",
          duration_seconds: 1.1,
          step_type: "tool",
          tool_name: "run_command",
          tool_info: { parameters: { toolSummary: "Read live progress and active processes" } },
        });
        await new Promise((r) => setTimeout(r, 25));
        return {
          conversationId: cid,
          status: "SUCCESS",
          response: "Everything is healthy.",
          durationSeconds: 1.6,
        };
      },
    });

    await bridge.handleIncomingEvent({
      event_id: "evt_1",
      message_id: "om_user_1",
      chat_id: "oc_dm_1",
      chat_type: "p2p",
      sender_id: "ou_test_user",
      sender_type: "user",
      message_type: "text",
      content: "/new check status",
    });
    const run = bridge.activeRuns.get("default:oc_dm_1:ou_test_user");
    if (run?.completionPromise) await run.completionPromise;
    await bridge.stop();

    assert.ok(fakeLark.patchedCards.length >= 2, "expected live patches + final collapsed patch");
    const runningWithPanel = fakeLark.patchedCards.find((p) => {
      const panel = p.card?.body?.elements?.find((e) => e.tag === "collapsible_panel");
      return panel && panel.expanded === true;
    });
    assert.ok(runningWithPanel, "expected an expanded collapsible_panel while running");
    const runningBody = runningWithPanel.card.body.elements.find((e) => e.tag === "collapsible_panel").elements[0].content;
    assert.match(runningBody, /Analyz(?:ing|ed) live_progress\.log #L1-5/);

    const finalPatch = fakeLark.patchedCards[fakeLark.patchedCards.length - 1];
    const finalPanel = finalPatch.card.body.elements.find((e) => e.tag === "collapsible_panel");
    assert.ok(finalPanel, "expected collapsible_panel on final dashboard card");
    assert.equal(finalPanel.expanded, false, "expected collapsible_panel to auto-collapse on completion");
    assert.equal(finalPanel.header.title.content, "**Explored 1 file, ran 1 command**");
    assert.match(finalPanel.elements[0].content, /✓ Analyzed live_progress\.log #L1-5 · 0\.4s/);
    assert.match(finalPanel.elements[0].content, /✓ Ran read live progress and active processes · 1\.1s/);

    // Verify FEISHU_STREAM_STEPS=off omits collapsible_panel completely
    const fakeLarkOff = makeFakeLark();
    const bridgeOff = new FeishuBridge(
      { ...config, stateDir: join(dir, "state-off"), streamSteps: false },
      {
        larkClient: fakeLarkOff,
        includeCliTitles: false,
        runAgyTurnImpl: async ({ onInit, onStepUpdate }) => {
          onInit?.({ conversationId: cid });
          onStepUpdate?.({
            conversation_id: cid,
            step_index: 1,
            state: "DONE",
            step_type: "tool",
            tool_name: "read_file",
            tool_info: { parameters: { Path: "/repo/a.txt" } },
          });
          return { conversationId: cid, status: "SUCCESS", response: "OK", durationSeconds: 0.5 };
        },
      }
    );
    await bridgeOff.handleIncomingEvent({
      event_id: "evt_2",
      message_id: "om_user_2",
      chat_id: "oc_dm_2",
      chat_type: "p2p",
      sender_id: "ou_test_user",
      sender_type: "user",
      message_type: "text",
      content: "/new hello",
    });
    const runOff = bridgeOff.activeRuns.get("default:oc_dm_2:ou_test_user");
    if (runOff?.completionPromise) await runOff.completionPromise;
    await bridgeOff.stop();

    assert.ok(fakeLarkOff.patchedCards.length > 0, "expected a final dashboard update");
    for (const p of fakeLarkOff.patchedCards) {
      const hasPanel = p.card?.body?.elements?.some((e) => e.tag === "collapsible_panel");
      assert.equal(hasPanel, false, "FEISHU_STREAM_STEPS=off should not render collapsible_panel");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
