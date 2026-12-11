import assert from "node:assert/strict";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildAgyArgs, checkAgyExecutable, discoverSessions, fetchAgyConversationTitles, normalizeAgyOutcome, runAgyTurn } from "../lib/agy.mjs";
import { EventConsumerSupervisor, LarkClient, TokenBucket } from "../lib/lark.mjs";
import { SwarmWatcher } from "../lib/swarm-watcher.mjs";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

test("SwarmWatcher handles delayed creation, split UTF-8, delivery-failure retry, rotation, and watermark dedup", async () => {
  const root = mkdtempSync(join(tmpdir(), "feishu-watch-"));
  const cid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const swarmDir = join(root, "brain", cid, ".system_generated", "swarm");
  const boardPath = join(swarmDir, "board.jsonl");
  const seenEntries = [];
  const watermarks = [];
  let latestSnapshot = null;
  let failOnceOnSeq1 = true;

  const watcher = new SwarmWatcher({
    agyHome: root,
    conversationId: cid,
    pollIntervalMs: 50,
    onEntry: (e) => {
      if (e.seq === 1 && failOnceOnSeq1) {
        failOnceOnSeq1 = false;
        throw new Error("simulated transient Feishu delivery error");
      }
      seenEntries.push(e);
    },
    onSnapshot: (s) => {
      latestSnapshot = s;
    },
    onWatermark: (wm) => watermarks.push(wm),
  });

  try {
    watcher.start();
    await sleep(80);
    assert.equal(seenEntries.length, 0);

    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(
      join(swarmDir, "members.json"),
      JSON.stringify({
        title: "Live Feishu Test",
        members: { "glm-worker": { role: "worker", phase: "RUNNING", wake_mode: "working" } },
      })
    );
    writeFileSync(
      join(swarmDir, "plan.json"),
      JSON.stringify({ goal: { title: "Ship Bridge", line: "Test live tailing" } })
    );

    const line1Buf = Buffer.from(
      JSON.stringify({ seq: 1, agent: "glm-worker", text: "你好🐝世界", time: "10:00:00" }) + "\n",
      "utf8"
    );
    const splitAt = line1Buf.indexOf(Buffer.from("🐝", "utf8")) + 2;
    writeFileSync(boardPath, line1Buf.subarray(0, splitAt));
    await sleep(120);
    assert.equal(seenEntries.length, 0, "incomplete line must not emit");

    // Append rest of line 1: first attempt throws, watermark must NOT advance, next poll delivers!
    appendFileSync(boardPath, line1Buf.subarray(splitAt));
    await sleep(220);
    assert.equal(seenEntries.length, 1);
    assert.equal(seenEntries[0].text, "你好🐝世界");
    assert.equal(latestSnapshot?.title, "Live Feishu Test");

    // Atomic rotation (new inode via rename)
    const rotatedTmp = join(swarmDir, "board.jsonl.new");
    writeFileSync(
      rotatedTmp,
      JSON.stringify({ seq: 1, agent: "glm-worker", text: "dup" }) +
        "\n" +
        JSON.stringify({ seq: 2, agent: "codex-worker", text: "[done] Verified" }) +
        "\n"
    );
    renameSync(rotatedTmp, boardPath);
    await sleep(150);
    assert.equal(seenEntries.length, 2);
    assert.equal(seenEntries[1].seq, 2);

    // In-place truncation (same inode, smaller size) + concurrent flush() serialization check
    writeFileSync(
      boardPath,
      JSON.stringify({ seq: 3, agent: "verifier", text: "[done] Truncated ok" }) + "\n"
    );
    await Promise.all([watcher.flush(), watcher.flush()]);
    assert.equal(seenEntries.length, 3);
    assert.equal(seenEntries[2].seq, 3);

    const savedWm = watcher.getWatermark();
    assert.equal(savedWm.lastSeq, 3);
    await watcher.stop();

    // Restart watcher with persisted watermark — must not re-emit seq <= 3
    const seenAfterRestart = [];
    const watcher2 = new SwarmWatcher({
      agyHome: root,
      conversationId: cid,
      initialWatermark: savedWm,
      pollIntervalMs: 50,
      onEntry: (e) => seenAfterRestart.push(e),
    });
    watcher2.start();
    await sleep(120);
    assert.equal(seenAfterRestart.length, 0);
    appendFileSync(
      boardPath,
      JSON.stringify({ seq: 4, agent: "verifier", text: "[APPROVED]" }) + "\n"
    );
    await sleep(150);
    assert.equal(seenAfterRestart.length, 1);
    assert.equal(seenAfterRestart[0].seq, 4);
    await watcher2.stop();
  } finally {
    await watcher.stop().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test("runAgyTurn passes --print= safely, normalizes statuses, and SIGKILLs SIGTERM-ignoring grandchild after leader exit", async () => {
  const root = mkdtempSync(join(tmpdir(), "feishu-agy-"));
  const fakeAgy = join(root, "fake-agy.mjs");
  const argsOut = join(root, "captured-args.json");
  const grandchildPidFile = join(root, "grandchild.pid");

  writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(argsOut)}, JSON.stringify(args));

const cid = "12345678-1234-1234-1234-1234567890ab";
process.stdout.write(JSON.stringify({ event: "init", conversation_id: cid, init: { permission_mode: "request-review" } }) + "\\n");

if (process.env.FAKE_AGY_ORPHAN === "1") {
  // Spawn a grandchild that IGNORES SIGTERM and closes stdio, while leader exits quickly on SIGTERM!
  const child = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
    { stdio: "ignore" }
  );
  writeFileSync(${JSON.stringify(grandchildPidFile)}, String(child.pid));
  process.on("SIGTERM", () => process.exit(0));
  setInterval(() => {}, 1000);
} else {
  process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_type: "ask_permission", text_delta: "Approve?" } }) + "\\n");
  process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "Done!" } }) + "\\n");
  process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: cid, status: "SUCCESS", response: "Done!", duration_seconds: 1.2, usage: { total_tokens: 42 } } }) + "\\n");
}
`
  );
  chmodSync(fakeAgy, 0o755);

  try {
    const builtDefault = buildAgyArgs({ prompt: "hello" });
    assert.ok(builtDefault.includes("--print-timeout=0s"));

    const built = buildAgyArgs({ prompt: "-leading dash\nline2", printTimeout: "300s" });
    assert.ok(built.includes("--print=-leading dash\nline2"));
    assert.ok(built.includes("--print-timeout=300s"));

    // Status normalization checks
    assert.equal(normalizeAgyOutcome({ aborted: false, exitCode: 0, finalResult: { status: "WAITING" } }), "BLOCKED");
    assert.equal(normalizeAgyOutcome({ aborted: false, exitCode: 0, finalResult: { status: "INTERRUPTED" } }), "STOPPED");
    assert.equal(normalizeAgyOutcome({ aborted: false, exitCode: 0, finalResult: { status: "INVALID" } }), "ERROR");
    assert.equal(
      normalizeAgyOutcome({
        aborted: false,
        exitCode: 3,
        finalResult: {
          status: "ERROR",
          finished_reason: "print_timeout",
          error: "print timeout after 900s with the turn still in progress; the response is partial",
        },
      }),
      "TIMEOUT"
    );
    assert.equal(
      normalizeAgyOutcome({
        aborted: false,
        exitCode: 0,
        finalResult: { status: "DEADLINE_EXCEEDED" },
      }),
      "TIMEOUT"
    );
    assert.equal(
      normalizeAgyOutcome({
        aborted: false,
        exitCode: 3,
        finalResult: null,
        stderrText: "[agy] print timeout after 900s with turn in progress; returning partial output",
      }),
      "TIMEOUT"
    );
    assert.equal(
      normalizeAgyOutcome({ aborted: false, exitCode: 0, finalResult: null, stderrText: "Permission denied in headless mode" }),
      "BLOCKED"
    );

    let initCid = "";
    let permCount = 0;
    const res = await runAgyTurn({
      agyBin: fakeAgy,
      prompt: "-leading dash\nsecond line",
      cwd: root,
      printTimeout: "60s",
      onInit: ({ conversationId }) => {
        initCid = conversationId;
      },
      onPermissionRequest: () => {
        permCount += 1;
      },
    });
    assert.equal(initCid, "12345678-1234-1234-1234-1234567890ab");
    assert.equal(permCount, 1);
    assert.equal(res.status, "SUCCESS");
    const captured = JSON.parse(readFileSync(argsOut, "utf8"));
    assert.ok(captured.includes("--print=-leading dash\nsecond line"));

    // Abort must wait for SIGKILL to kill SIGTERM-ignoring grandchild even after leader exits!
    const ac = new AbortController();
    const runPromise = runAgyTurn({
      agyBin: fakeAgy,
      prompt: "orphan test",
      cwd: root,
      killGraceMs: 250,
      signal: ac.signal,
      env: { ...process.env, FAKE_AGY_ORPHAN: "1" },
      onInit: () => {
        setTimeout(() => ac.abort(), 150);
      },
    });

    const stopped = await runPromise;
    assert.equal(stopped.aborted, true);
    assert.equal(stopped.status, "STOPPED");

    const grandchildPid = Number.parseInt(readFileSync(grandchildPidFile, "utf8"), 10);
    assert.equal(isPidAlive(grandchildPid), false, "SIGTERM-ignoring grandchild must be SIGKILL'd");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("discoverSessions sorts by .db mtime descending, badges busy wal, and enriches swarm metadata", async () => {
  const root = mkdtempSync(join(tmpdir(), "feishu-disc-"));
  const convDir = join(root, "conversations");
  mkdirSync(convDir, { recursive: true });

  const oldId = "11111111-1111-1111-1111-111111111111";
  const newId = "22222222-2222-2222-2222-222222222222";
  writeFileSync(join(convDir, `${oldId}.db`), "db1");
  writeFileSync(join(convDir, `${newId}.db`), "db2");
  writeFileSync(join(convDir, `${newId}.db-wal`), "waldata");
  writeFileSync(join(convDir, `${newId}.db-shm`), "shmdata");

  const tOld = new Date(Date.now() - 3600_000);
  const tNew = new Date(Date.now() - 10_000);
  utimesSync(join(convDir, `${oldId}.db`), tOld, tOld);
  utimesSync(join(convDir, `${newId}.db`), tNew, tNew);
  utimesSync(join(convDir, `${newId}.db-wal`), tNew, tNew);

  const swarmDir = join(root, "brain", newId, ".system_generated", "swarm");
  mkdirSync(swarmDir, { recursive: true });
  writeFileSync(
    join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Payments Refactor",
      members: { coordinator: { role: "coordinator", phase: "RUNNING", wake_mode: "working" } },
    })
  );

  try {
    const list = await discoverSessions({
      agyHome: root,
      includeCliTitles: false,
      limit: 10,
    });
    assert.equal(list.length, 2);
    assert.equal(list[0].conversationId, newId);
    assert.equal(list[0].isSwarm, true);
    assert.equal(list[0].busy, true);
    assert.equal(list[0].title, "Payments Refactor");
    assert.equal(list[1].conversationId, oldId);
    assert.equal(list[1].busy, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("agy version and conversation probes reap a process that ignores SIGTERM", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "feishu-agy-probe-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agyBin = join(root, "agy.mjs");
  const log = join(root, "signals");
  writeFileSync(agyBin, `#!${process.execPath}
import { appendFileSync } from "node:fs";
const log = ${JSON.stringify(log)};
process.on("SIGTERM", () => appendFileSync(log, process.argv[2] + " " + process.pid + "\\n"));
// Bound the fixture lifetime if escalation regresses.
setTimeout(() => { appendFileSync(log, "survived\\n"); process.exit(42); }, 5000);
`, { mode: 0o755 });
  const options = { timeoutMs: 2000, killGraceMs: 250 };
  const [version, titles] = await Promise.all([
    checkAgyExecutable(agyBin, options),
    fetchAgyConversationTitles({ agyBin, ...options }),
  ]);
  assert.equal(version.ok, false);
  assert.match(version.error, /timed out after 2000ms/);
  assert.deepEqual(titles, new Map());
  const lines = readFileSync(log, "utf8").trim().split("\n");
  assert.deepEqual(lines.map(line => line.split(" ")[0]).sort(), ["--version", "conversations"]);
  for (const line of lines) assert.equal(isPidAlive(Number(line.split(" ")[1])), false);
});

test("LarkClient verifies argv/stdin JSON, reuses idempotency-key on 429 retry, and SIGKILLs hung CLI", async () => {
  const root = mkdtempSync(join(tmpdir(), "feishu-lark-cli-"));
  const fakeLark = join(root, "fake-lark-im.mjs");
  const logFile = join(root, "calls.jsonl");
  const attemptFile = join(root, "attempts.txt");

  writeFileSync(
    fakeLark,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
let stdin = "";
if (!process.stdin.isTTY) {
  for await (const chunk of process.stdin) stdin += chunk.toString("utf8");
}

appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, stdin }) + "\\n");

if (process.env.FAKE_LARK_HANG === "1") {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
} else if (args.includes("+messages-send")) {
  appendFileSync(${JSON.stringify(attemptFile)}, "1\\n");
  const n = readFileSync(${JSON.stringify(attemptFile)}, "utf8").trim().split("\\n").length;
  if (n === 1) {
    process.stderr.write(JSON.stringify({ ok: false, error: { type: "network", subtype: "rate_limit", message: "429 too many requests" } }) + "\\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ ok: true, data: { message_id: "om_sent_1" } }) + "\\n");
} else if (args.includes("patch")) {
  process.stdout.write(JSON.stringify({ ok: true }) + "\\n");
} else {
  process.stdout.write(JSON.stringify({ ok: true, data: { message_id: "om_rply_1" } }) + "\\n");
}
`
  );
  chmodSync(fakeLark, 0o755);

  try {
    const client = new LarkClient({
      larkBin: fakeLark,
      retryBaseMs: 50,
      timeoutMs: 5000,
      killGraceMs: 200,
    });

    const card = { schema: "2.0", header: { title: { tag: "plain_text", content: "Hi" } }, body: { elements: [] } };
    const sent = await client.sendCard({ chatId: "oc_123", card, idempotencyKey: "fixed_idem_key" });
    assert.equal(sent.messageId, "om_sent_1");

    await client.patchCard({ messageId: "om_sent_1", card });

    const lines = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(lines.length, 3);
    // Both 429 attempts reused the exact same --idempotency-key!
    assert.equal(lines[0].args[lines[0].args.indexOf("--idempotency-key") + 1], "fixed_idem_key");
    assert.equal(lines[1].args[lines[1].args.indexOf("--idempotency-key") + 1], "fixed_idem_key");
    assert.deepEqual(JSON.parse(lines[1].stdin), card);
    // Patch sends double-encoded { content: JSON.stringify(card) } on stdin
    assert.deepEqual(JSON.parse(JSON.parse(lines[2].stdin).content), card);

    // Timeout kills SIGTERM-ignoring hung CLI via SIGKILL
    const hungClient = new LarkClient({
      larkBin: fakeLark,
      env: { ...process.env, FAKE_LARK_HANG: "1" },
      timeoutMs: 2000,
      killGraceMs: 120,
    });
    const callCount = () => readFileSync(logFile, "utf8").trim().split("\n").length;
    await assert.rejects(hungClient.patchCard({ messageId: "om_1", card }), { code: "LARK_CLI_TIMEOUT" });
    assert.equal(callCount(), 4, "local deadline must end the retry loop after one attempt");

    const controller = new AbortController();
    const aborted = assert.rejects(
      hungClient.patchCard({ messageId: "om_1", card, signal: controller.signal }),
      { name: "AbortError" }
    );
    const deadline = Date.now() + 1800;
    while (callCount() === 4 && Date.now() < deadline) await sleep(10);
    controller.abort();
    await aborted;
    assert.equal(callCount(), 5, "the in-flight patch must be cancelled without retry");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("EventConsumerSupervisor keeps stdin open, reconnects, and rejects start() on auth error", async () => {
  const root = mkdtempSync(join(tmpdir(), "feishu-lark-sup-"));
  const fakeLark = join(root, "fake-lark.mjs");
  const counterFile = join(root, "runs.txt");

  writeFileSync(
    fakeLark,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
if (args[0] === "event" && args[1] === "status") {
  process.stdout.write(JSON.stringify({ apps: [{ consumers: [{ event_key: "im.message.receive_v1", dropped: 0 }] }] }) + "\\n");
  process.exit(0);
}

appendFileSync(${JSON.stringify(counterFile)}, "1\\n");
const runNum = readFileSync(${JSON.stringify(counterFile)}, "utf8").trim().split("\\n").length;

process.stdin.resume();
process.stdin.on("end", () => {
  process.stderr.write("[event] exited — received 0 event(s) in 0s (reason: signal)\\n");
  process.exit(0);
});

if (process.env.FAKE_LARK_AUTH_FAIL === "1") {
  process.stderr.write(JSON.stringify({ ok: false, error: { type: "auth", subtype: "missing_scope", message: "missing scope" } }) + "\\n");
  process.exit(3);
}

process.stderr.write("[event] ready event_key=im.message.receive_v1\\n");
process.stdout.write(JSON.stringify({ message_id: "om_evt_" + runNum, chat_id: "oc_1", sender_id: "ou_1", sender_type: "user", message_type: "text", content: "hello " + runNum }) + "\\n");

if (runNum === 1) {
  setTimeout(() => process.exit(4), 120);
}
`
  );
  chmodSync(fakeLark, 0o755);

  try {
    const received = [];
    let reconnects = 0;
    const sup = new EventConsumerSupervisor({
      larkBin: fakeLark,
      readyTimeoutMs: 3000,
      watchdogIntervalMs: 0,
      minBackoffMs: 100,
      maxBackoffMs: 200,
      onEvent: async (evt) => {
        received.push(evt.message_id);
      },
      onReconnect: () => {
        reconnects += 1;
      },
    });

    sup.start();
    const deadline = Date.now() + 4000;
    while (received.length < 2 && Date.now() < deadline) {
      await sleep(50);
    }
    await sup.stop();

    assert.deepEqual(received, ["om_evt_1", "om_evt_2"]);
    assert.equal(reconnects, 1);

    let fatalErr = null;
    const authSup = new EventConsumerSupervisor({
      larkBin: fakeLark,
      env: { ...process.env, FAKE_LARK_AUTH_FAIL: "1" },
      watchdogIntervalMs: 0,
      onFatal: (err) => {
        fatalErr = err;
      },
    });
    await assert.rejects(() => authSup.start(), /missing_scope/);
    assert.ok(fatalErr && fatalErr.message.includes("missing_scope"));

    // Verify cancelQueued(predicate) receives (evt, ingestSeq) so events AFTER /stop are preserved!
    const supQueue = new EventConsumerSupervisor({ larkBin: fakeLark, watchdogIntervalMs: 0 });
    supQueue.queue = [
      { evt: { message_id: "om_before", chat_id: "oc_1" }, ingestSeq: 1 },
      { evt: { message_id: "om_after", chat_id: "oc_1" }, ingestSeq: 3 },
    ];
    const removed = supQueue.cancelQueued((evt, seq) => seq < 2 && evt.chat_id === "oc_1");
    assert.equal(removed, 1);
    assert.equal(supQueue.queue.length, 1);
    assert.equal(supQueue.queue[0].evt.message_id, "om_after");

    // Verify TokenBucket.acquire({ signal }) aborts immediately even with 8 waiters queued ahead!
    const bucket = new TokenBucket({ ratePerSec: 1, burst: 1 });
    await bucket.acquire(); // drain burst
    const aheadControllers = Array.from({ length: 8 }, () => new AbortController());
    const aheadPromises = aheadControllers.map((c) => bucket.acquire({ signal: c.signal }).catch(() => {}));
    const targetAc = new AbortController();
    const t0 = Date.now();
    const targetP = bucket.acquire({ signal: targetAc.signal });
    targetAc.abort();
    await assert.rejects(() => targetP, (err) => err.name === "AbortError");
    assert.ok(Date.now() - t0 < 200, "aborted bucket waiter must reject immediately");
    for (const c of aheadControllers) c.abort();
    await Promise.allSettled(aheadPromises);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
