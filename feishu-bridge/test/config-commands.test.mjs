import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  buildFreshSessionPrompt,
  buildScopeKey,
  hasStructuredBotMention,
  parseCommand,
  stripMentions,
} from "../lib/commands.mjs";
import {
  loadConfig,
  parseEnvContent,
  resolveAllowedWorkspace,
  revalidateWorkspaceForSpawn,
} from "../lib/config.mjs";

test("parseEnvContent handles quotes, exports, and inline comments", () => {
  const parsed = parseEnvContent(`
    # comment
    export FEISHU_ALLOWED_OPEN_IDS="ou_alice123,ou_bob456"
    FEISHU_BUSY_POLICY=queue # inline comment
    FEISHU_BOT_PROFILE='prod'
  `);
  assert.equal(parsed.FEISHU_ALLOWED_OPEN_IDS, "ou_alice123,ou_bob456");
  assert.equal(parsed.FEISHU_BUSY_POLICY, "queue");
  assert.equal(parsed.FEISHU_BOT_PROFILE, "prod");
});

test("loadConfig enforces fail-closed allowlists, group bot open_id, env perms, and binary precedence", () => {
  const dir = mkdtempSync(join(tmpdir(), "feishu-cfg-"));
  try {
    const empty = loadConfig({ env: {}, cwd: dir, homeDir: dir, requireAllowlist: true });
    assert.ok(empty.errors.some((e) => e.includes("FEISHU_ALLOWED_OPEN_IDS")));

    const allowAll = loadConfig({
      env: { FEISHU_ALLOW_ALL: "true", FEISHU_ALLOWED_OPEN_IDS: "ou_valid1234" },
      cwd: dir,
      homeDir: dir,
    });
    assert.ok(allowAll.errors.some((e) => e.includes("FEISHU_ALLOW_ALL")));

    const groupMissingBotId = loadConfig({
      env: {
        FEISHU_ALLOWED_OPEN_IDS: "ou_valid1234",
        FEISHU_ALLOWED_CHAT_IDS: "oc_group1234",
        FEISHU_ALLOW_GROUPS: "true",
      },
      cwd: dir,
      homeDir: dir,
    });
    assert.ok(groupMissingBotId.errors.some((e) => e.includes("FEISHU_BOT_OPEN_ID")));

    // Permissive env file (0644) must fail closed on start
    const envPath = join(dir, "feishu-bridge.env");
    writeFileSync(envPath, "FEISHU_ALLOWED_OPEN_IDS=ou_valid1234\nAGY_BIN=/custom/agy\n");
    chmodSync(envPath, 0o644);
    const permFail = loadConfig({ env: {}, envFile: envPath, cwd: dir, homeDir: dir });
    assert.ok(permFail.errors.some((e) => e.includes("chmod 600")));

    // Once chmod 600, env file AGY_BIN overrides shim FEISHU_DEFAULT_AGY_BIN
    chmodSync(envPath, 0o600);
    const valid = loadConfig({
      env: {
        FEISHU_DEFAULT_AGY_BIN: "/shim/agy",
        FEISHU_DEFAULT_LARK_BIN: "/shim/lark-cli",
        FEISHU_ALLOWED_CHAT_IDS: "oc_group1234",
        FEISHU_BOT_OPEN_ID: "ou_bot9999",
        FEISHU_ALLOW_GROUPS: "true",
      },
      envFile: envPath,
      cwd: dir,
      homeDir: dir,
    });
    assert.deepEqual(valid.errors, []);
    assert.equal(valid.agyBin, "/custom/agy");
    assert.equal(valid.larkBin, "/shim/lark-cli");
    assert.equal(valid.agyHome, join(dir, ".gemini", "antigravity-cli"));
    assert.equal(valid.agyDangerouslySkipPermissions, false);
    assert.equal(valid.agyMode, "");
    assert.equal(valid.agyPrintTimeout, "0s");
    assert.equal(valid.readyTimeoutMs, 120_000);
    assert.equal(valid.postTurnWatchMs, 6 * 60 * 60 * 1000);
    const extended = loadConfig({
      env: { FEISHU_READY_TIMEOUT_MS: "600000", FEISHU_POST_TURN_WATCH_MS: "86400000" },
      envFile: envPath, cwd: dir, homeDir: dir,
    });
    assert.equal(extended.readyTimeoutMs, 600_000);
    assert.equal(extended.postTurnWatchMs, 86_400_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig clamps positive timeouts and preserves disabled and invalid settings", () => {
  for (const [ready, watch, expectedReady, expectedWatch] of [
    ["1200000", "172800000", 900_000, 86_400_000],
    ["1", "1", 2_000, 1],
    ["+30000", "1h", 30_000, 21_600_000],
    ["0", "0", 120_000, 0],
    ["-1", "invalid", 120_000, 21_600_000],
  ]) {
    const config = loadConfig({
      env: { FEISHU_READY_TIMEOUT_MS: ready, FEISHU_POST_TURN_WATCH_MS: watch },
      envFile: join(tmpdir(), "unused-swarm-config-for-timeout-test.env"),
    });
    assert.equal(config.readyTimeoutMs, expectedReady);
    assert.equal(config.postTurnWatchMs, expectedWatch);
  }
});

test("workspace containment blocks symlink escapes and disables remote switching when unset", () => {
  const root = mkdtempSync(join(tmpdir(), "feishu-ws-"));
  const allowed = join(root, "allowed");
  const inside = join(allowed, "project-a");
  const outside = join(root, "outside");
  mkdirSync(inside, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const escapeLink = join(allowed, "escape-link");
  symlinkSync(outside, escapeLink);

  try {
    const disabled = resolveAllowedWorkspace(inside, {
      allowedWorkspaces: [],
      defaultCwd: allowed,
      homeDir: root,
    });
    assert.equal(disabled.ok, false);

    const ok = resolveAllowedWorkspace(inside, {
      allowedWorkspaces: [allowed],
      defaultCwd: allowed,
      homeDir: root,
    });
    assert.equal(ok.ok, true);

    const escaped = resolveAllowedWorkspace(escapeLink, {
      allowedWorkspaces: [allowed],
      defaultCwd: allowed,
      homeDir: root,
    });
    assert.equal(escaped.ok, false);

    const cfg = loadConfig({
      env: {
        FEISHU_ALLOWED_OPEN_IDS: "ou_valid1234",
        FEISHU_DEFAULT_CWD: inside,
      },
      cwd: inside,
      homeDir: root,
    });
    assert.equal(revalidateWorkspaceForSpawn(inside, cfg).ok, true);
    assert.equal(revalidateWorkspaceForSpawn(outside, cfg).ok, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("command parser handles CJK bot mentions, full-width slashes, Chinese aliases, and --cwd", () => {
  const cjkStripped = stripMentions("@蜂群机器人 /stop", [
    { id: "ou_bot123", key: "@_user_1", name: "蜂群机器人" },
  ]);
  assert.equal(cjkStripped, "/stop");
  assert.equal(parseCommand(cjkStripped).type, "stop");

  // GLM #67 & Codex #65 CJK punctuation, CJK-adjacent mentions, @_user_1 vs @_user_10, Bot vs Bot 2
  assert.equal(
    parseCommand(stripMentions("@飞书助手，/stop", [{ id: "ou_b", name: "飞书助手" }])).type,
    "stop"
  );
  assert.equal(
    parseCommand(stripMentions("@飞书助手：/stop", [{ id: "ou_b", name: "飞书助手" }])).type,
    "stop"
  );
  assert.equal(
    parseCommand(stripMentions("@飞书助手）／停止", [{ id: "ou_b", name: "飞书助手" }])).type,
    "stop"
  );
  assert.equal(
    stripMentions("@蜂群机器人。开始", [{ id: "ou_b", name: "蜂群机器人" }]),
    "。开始"
  );
  assert.equal(stripMentions("@Bot ?", [{ id: "ou_b", name: "Bot" }]), "?");
  assert.equal(stripMentions("@Bot ！急", [{ id: "ou_b", name: "Bot" }]), "！急");
  assert.equal(
    stripMentions("你好@蜂群机器人", [{ id: "ou_b", name: "蜂群机器人" }]),
    "你好"
  );
  assert.equal(
    stripMentions("@_user_10 @_user_1 /status", [
      { id: "ou_a", key: "@_user_1", name: "Bot" },
      { id: "ou_b", key: "@_user_10", name: "Bot 2" },
    ]),
    "/status"
  );
  assert.equal(
    stripMentions("@Bot 2 /board", [
      { id: "ou_a", name: "Bot" },
      { id: "ou_b", name: "Bot 2" },
    ]),
    "/board"
  );
  assert.equal(stripMentions("@_user_1你好", []), "你好");

  const stripped = stripMentions("@_user_1  ／新任务 --cwd \"/tmp/my repo\" Build auth", [
    { id: "ou_bot123", key: "@_user_1", name: "SwarmBot" },
  ]);
  assert.equal(stripped, '／新任务 --cwd "/tmp/my repo" Build auth');

  const parsedNew = parseCommand(stripped);
  assert.equal(parsedNew.type, "new");
  assert.equal(parsedNew.cwd, "/tmp/my repo");
  assert.equal(parsedNew.task, "Build auth");
  assert.equal(parsedNew.cwdError, "");

  assert.ok(parseCommand("/new --cwd=").cwdError.includes("Missing path"));
  assert.ok(parseCommand("/new --cwd").cwdError.includes("Missing path"));

  assert.equal(parseCommand("／继续 2").type, "resume");
  assert.equal(parseCommand("／继续 2").target, "2");
  assert.equal(parseCommand("/停止").type, "stop");
  assert.equal(parseCommand("/取消").type, "cancel");
  assert.equal(parseCommand("/看板 12").limit, 12);
  assert.equal(parseCommand("/状态").type, "status");
  assert.equal(parseCommand("/会话").type, "sessions");
  assert.equal(parseCommand("/帮助").type, "help");

  const swarmDirect = parseCommand("/all-in-1-swarm Fix tests");
  assert.equal(swarmDirect.type, "message");
  assert.equal(swarmDirect.explicitSwarm, true);

  assert.equal(
    buildFreshSessionPrompt("Add tests", { autoSwarmPrefix: true }),
    "/all-in-1-swarm Add tests"
  );
  assert.equal(
    buildFreshSessionPrompt("/all-in-1-swarm Add tests", { autoSwarmPrefix: true }),
    "/all-in-1-swarm Add tests"
  );
  assert.equal(
    buildFreshSessionPrompt("Add tests", { autoSwarmPrefix: false }),
    "Add tests"
  );
});

test("Rolecast commands reach the swarm once and preserve task punctuation", () => {
  for (const suffix of [
    ":allocate-rolecast 7 plan then review", ":deallocate-rolecast 7", ":rolecast1",
    ":list-rolecast", ":list-rolecasts", ":edit-rolecast 7 update reviewer", ":edit-rolecast",
    ":1", ":rolecast-999", ":rolecast-fast_review", ":rolecasts", ":rolecast",
    " rolecast1", " allocate-rolecast plan", " deallocate-rolecast fast_review",
    " list-rolecast", " edit-rolecast 1 switch model",
  ]) {
    for (const slash of ["/", "／"]) {
      const raw = slash + "all-in-1-swarm" + (slash === "／" ? suffix.replace(":", "：") : suffix);
      const canonical = "/all-in-1-swarm" + suffix;
      const command = parseCommand(raw);
      assert.equal(command.type, "message");
      assert.equal(command.explicitSwarm, true, raw);
      assert.equal(command.text, canonical);
      assert.equal(buildFreshSessionPrompt(raw), canonical);
      if (suffix.startsWith(":")) {
        const spacedRaw = slash + "all-in-1-swarm " + (slash === "／" ? suffix.replace(":", "：") : suffix);
        const spacedCmd = parseCommand(spacedRaw);
        assert.equal(spacedCmd.type, "message", spacedRaw);
        assert.equal(spacedCmd.explicitSwarm, true, spacedRaw);
        assert.equal(spacedCmd.text, canonical, spacedRaw);
        assert.equal(buildFreshSessionPrompt(spacedRaw), canonical, spacedRaw);
      }
    }
  }
  assert.equal(parseCommand("／all-in-1-swarm：1 检查：甲／乙").text, "/all-in-1-swarm:1 检查：甲／乙");
  assert.equal(parseCommand("/all-in-1-swarm : hello").explicitSwarm, true);
  assert.equal(parseCommand("/all-in-1-swarm : hello").text, "/all-in-1-swarm : hello");
  for (const suffix of [":1bad", ":1000", ":rolecast-", ":other"]) {
    assert.equal(parseCommand("/all-in-1-swarm" + suffix).explicitSwarm, false);
  }
  for (const raw of [
    "/all-in-1-swarm:evolve Improve throughput",
    "/all-in-1-swarm :evolve Improve throughput",
    "／all-in-1-swarm：evolve Improve throughput",
    "／all-in-1-swarm ：evolve Improve throughput",
    "/all-in-1-swarm:optimize Tighten latency",
    "/all-in-1-swarm :optimize Tighten latency",
    "／all-in-1-swarm：optimize status --run evo-1",
    "/all-in-1-swarm :optimize status --run evo-1",
  ]) {
    const parsed = parseCommand(raw);
    assert.equal(parsed.type, "evolve", raw);
    assert.equal(parsed.mode, raw.includes("optimize") ? "optimize" : "evolve");
  }
  for (const raw of [
    "/all-in-1-swarm :evolve :2 Raise rubric accuracy",
    "/all-in-1-swarm :evolve:2 Raise rubric accuracy",
    "/all-in-1-swarm-evolve :2 Raise rubric accuracy",
    "/evolve :2 Raise rubric accuracy",
    "／all-in-1-swarm ：optimize ：2 降低延迟",
  ]) {
    const parsed = parseCommand(raw);
    assert.equal(parsed.type, "evolve", raw);
    assert.equal(parsed.subcommand, "start", raw);
    assert.equal(parsed.rolecast, "2", raw);
  }

  // Evolve & Optimize Rolecast management / empty-goal inspection -> explicitSwarm message (no run ID reserved)
  for (const mode of ["evolve", "optimize"]) {
    for (const raw of [
      `/all-in-1-swarm:${mode}:allocate-rolecast 2 Codex + Claude`,
      `／all-in-1-swarm：${mode}：allocate-rolecast 2 Codex + Claude`,
      `/all-in-1-swarm-${mode}:allocate-rolecast Codex + Claude`,
      `/all-in-1-swarm:${mode} allocate-rolecast 2 Codex + Claude`,
      `/all-in-1-swarm:${mode}:deallocate-rolecast 2`,
      `/all-in-1-swarm:${mode} deallocate-rolecast fast_opt`,
      `/all-in-1-swarm:${mode}:rolecasts`,
      `/all-in-1-swarm:${mode} rolecasts`,
      `/all-in-1-swarm:${mode}:list-rolecast`,
      `/all-in-1-swarm :${mode}:list-rolecast`,
      `/all-in-1-swarm :${mode} :list-rolecast`,
      `／all-in-1-swarm：${mode}：list-rolecast`,
      `／all-in-1-swarm ：${mode} ：list-rolecast`,
      `/all-in-1-swarm-${mode}:list-rolecast`,
      `/all-in-1-swarm-${mode} :list-rolecast`,
      `/all-in-1-swarm:${mode} list-rolecast`,
      `/all-in-1-swarm:${mode}:edit-rolecast 2 bump slots`,
      `/all-in-1-swarm :${mode} :edit-rolecast 2 bump slots`,
      `/all-in-1-swarm:${mode} edit-rolecast fast_opt bump slots`,
      `/all-in-1-swarm:${mode}:2`,
      `/all-in-1-swarm :${mode} :2`,
      `/all-in-1-swarm:${mode}:rolecast2`,
      `/all-in-1-swarm:${mode}:rolecast-fast_opt`,
      `/all-in-1-swarm:${mode} --rolecast 2`,
      `/${mode}:rolecasts`,
      `/${mode}:list-rolecast`,
      `/${mode} :list-rolecast`,
      `/${mode}:edit-rolecast 2`,
      `/${mode} :edit-rolecast 2`,
      `/${mode}:2`,
      `/${mode} :2`,
    ]) {
      const parsed = parseCommand(raw);
      assert.equal(parsed.type, "message", raw);
      assert.equal(parsed.explicitSwarm, true, raw);
      assert.equal(buildFreshSessionPrompt(raw), parsed.text, raw);
    }

    // Evolve & Optimize Rolecast execution with goal -> typed `evolve` start carrying `rolecast`
    for (const [raw, expectedRef, expectedGoal] of [
      [`/all-in-1-swarm:${mode}:2 Improve parser throughput`, "2", "Improve parser throughput"],
      [`／all-in-1-swarm：${mode}：2 提升吞吐：v2`, "2", "提升吞吐：v2"],
      [`/all-in-1-swarm-${mode}:rolecast-fast_opt Tighten p95`, "fast_opt", "Tighten p95"],
      [`/${mode}:rolecast3 Speed up index`, "3", "Speed up index"],
      [`/all-in-1-swarm:${mode} --rolecast 2 Improve parser throughput`, "2", "Improve parser throughput"],
      [`/all-in-1-swarm:${mode} —rolecast=fast_opt Tighten p95`, "fast_opt", "Tighten p95"],
      [`/all-in-1-swarm:${mode} rolecast2 Improve parser throughput`, "2", "Improve parser throughput"],
    ]) {
      const parsed = parseCommand(raw);
      assert.equal(parsed.type, "evolve", raw);
      assert.equal(parsed.mode, mode, raw);
      assert.equal(parsed.subcommand, "start", raw);
      assert.equal(parsed.rolecast, expectedRef, raw);
      assert.equal(parsed.args, expectedGoal, raw);
      assert.equal(parsed.error, "", raw);
    }

    // Combined --run + --rolecast in either order
    const both = parseCommand(`/all-in-1-swarm:${mode} --run run-9 --rolecast fast_opt Cut latency`);
    assert.equal(both.type, "evolve");
    assert.equal(both.runId, "run-9");
    assert.equal(both.rolecast, "fast_opt");
    assert.equal(both.args, "Cut latency");

    // Validation failures for invalid/duplicate/misplaced --rolecast
    assert.match(parseCommand(`/all-in-1-swarm:${mode} --rolecast 0 Cut latency`).error, /Invalid Rolecast/i);
    assert.match(parseCommand(`/all-in-1-swarm:${mode} --rolecast --run r1 Cut latency`).error, /Missing Rolecast/i);
    assert.match(parseCommand(`/all-in-1-swarm:${mode}:2 --rolecast 3 Cut latency`).error, /Duplicate/i);
    assert.match(parseCommand(`/all-in-1-swarm:${mode} status --rolecast 2`).error, /only supported/i);
    assert.equal(parseCommand(`/all-in-1-swarm:${mode}:1000 foo`).explicitSwarm, false);
    assert.equal(parseCommand(`/all-in-1-swarm:${mode}:bogus foo`).explicitSwarm, false);
    // Natural goal starting with a number remains plain start with no rolecast
    const numericGoal = parseCommand(`/all-in-1-swarm:${mode} 2 stages of caching`);
    assert.equal(numericGoal.type, "evolve");
    assert.equal(numericGoal.subcommand, "start");
    assert.equal(numericGoal.rolecast, undefined);
    assert.equal(numericGoal.args, "2 stages of caching");
  }
});

test("evolution slash commands parse typed sub-intents, mobile IME forms, and safe run IDs", () => {
  for (const mode of ["evolve", "optimize"]) {
    const command = `/all-in-1-swarm-${mode}`;

    // Bare command -> help
    assert.deepEqual(parseCommand(`／all-in-1-swarm-${mode}`), {
      type: "evolve",
      mode,
      subcommand: "help",
      runId: "",
      args: "",
      error: "",
      raw: command,
    });

    // Goal text (including words that start with status/apply/stop) -> start
    assert.equal(parseCommand(`${command} --fast Reduce latency`).subcommand, "start");
    assert.equal(parseCommand(`${command} status endpoint latency`).subcommand, "start");
    assert.equal(parseCommand(`${command} apply caching to parser`).subcommand, "start");
    assert.equal(parseCommand(`${command} stop button jitter`).subcommand, "start");

    // Subcommands with --run, --run=, em-dash —run, backticks
    assert.deepEqual(parseCommand(`\`${command} status —run run-1\``), {
      type: "evolve",
      mode,
      subcommand: "status",
      runId: "run-1",
      args: "",
      error: "",
      raw: `${command} status —run run-1`,
    });
    assert.deepEqual(parseCommand(`${command} resume --run=run-1 Keep latency under 50ms`), {
      type: "evolve",
      mode,
      subcommand: "resume",
      runId: "run-1",
      args: "Keep latency under 50ms",
      error: "",
      raw: `${command} resume --run=run-1 Keep latency under 50ms`,
    });
    assert.equal(parseCommand(`${command} stop --run run-1`).subcommand, "stop");
    assert.equal(parseCommand(`${command} apply --run run-1`).subcommand, "apply");

    // Reject forbidden IM flags and invalid run IDs
    assert.match(parseCommand(`${command} status --state-dir /tmp/evil`).error, /not allowed/i);
    assert.match(parseCommand(`${command} status --repo=/tmp/evil`).error, /not allowed/i);
    assert.match(parseCommand(`${command} start --input /etc/passwd`).error, /not allowed/i);
    assert.match(parseCommand(`${command} --fast improve foo --state-dir /tmp/evil`).error, /not allowed/i);
    assert.match(parseCommand(`${command} --run evo-123`).error, /Missing goal text/i);
    assert.match(parseCommand(`${command} status --run ../escape`).error, /Invalid run ID/i);
    assert.match(parseCommand(`${command} status --run --bad`).error, /Missing run ID/i);
    assert.match(parseCommand(`${command} status --run a --run b`).error, /Duplicate/i);

    assert.equal(buildFreshSessionPrompt(command), command);
    assert.equal(buildFreshSessionPrompt(`／all-in-1-swarm-${mode}`), command);
    assert.notEqual(parseCommand(`${command}-other`).type, "evolve");
    assert.equal(buildFreshSessionPrompt(`${command}-other`), `/all-in-1-swarm ${command}-other`);
  }

  // `/new /all-in-1-swarm-evolve <goal>` populates nested evolve command
  const viaNew = parseCommand("/new /all-in-1-swarm-evolve Improve throughput");
  assert.equal(viaNew.type, "new");
  assert.equal(viaNew.evolve?.type, "evolve");
  assert.equal(viaNew.evolve?.mode, "evolve");
  assert.equal(viaNew.evolve?.subcommand, "start");
  assert.equal(viaNew.evolve?.args, "Improve throughput");
});

test("hasStructuredBotMention fails closed without botOpenId and rejects colleague mentions", () => {
  const evt = {
    content: "@_user_1 /stop",
    mentions: [{ id: "ou_bot1234", key: "@_user_1", name: "Bot" }],
  };
  assert.equal(hasStructuredBotMention(evt, "ou_bot1234"), true);
  assert.equal(hasStructuredBotMention(evt, "ou_other999"), false);
  assert.equal(hasStructuredBotMention(evt, ""), false);
  assert.equal(hasStructuredBotMention({ content: "/stop", mentions: [] }, "ou_bot1234"), false);

  const dmKey = buildScopeKey({
    botProfile: "default",
    chatId: "oc_dm1",
    chatType: "p2p",
    senderId: "ou_user1",
    threadId: "omt_1",
  });
  const groupKeyA = buildScopeKey({
    botProfile: "default",
    chatId: "oc_grp1",
    chatType: "group",
    senderId: "ou_user1",
    threadId: "omt_a",
  });
  const groupKeyB = buildScopeKey({
    botProfile: "default",
    chatId: "oc_grp1",
    chatType: "group",
    senderId: "ou_user1",
    threadId: "omt_b",
  });
  assert.equal(dmKey, "default:oc_dm1:ou_user1");
  assert.notEqual(groupKeyA, groupKeyB);
});

test("parseCommand parses /model (/模型) with model slug, effort level, flags, natural spaces, and reset", () => {
  const show = parseCommand("/model");
  assert.equal(show.type, "model");
  assert.equal(show.model, "");
  assert.equal(show.effort, "");
  assert.equal(show.reset, false);
  assert.equal(show.error, "");

  const zhShow = parseCommand("／模型");
  assert.equal(zhShow.type, "model");
  assert.equal(zhShow.model, "");

  const withEffort = parseCommand("/model gemini-4-hydrogen medium");
  assert.equal(withEffort.type, "model");
  assert.equal(withEffort.model, "gemini-4-hydrogen");
  assert.equal(withEffort.effort, "medium");
  assert.equal(withEffort.effortExplicit, true);

  const spaced = parseCommand("/模型 gemini 4 hydrogen high");
  assert.equal(spaced.type, "model");
  assert.equal(spaced.model, "gemini-4-hydrogen");
  assert.equal(spaced.effort, "high");

  const withFlag = parseCommand("/model gemini-4-hydrogen —effort xhigh");
  assert.equal(withFlag.type, "model");
  assert.equal(withFlag.model, "gemini-4-hydrogen");
  assert.equal(withFlag.effort, "xhigh");

  const effortOnly = parseCommand("/model --effort=low");
  assert.equal(effortOnly.type, "model");
  assert.equal(effortOnly.model, "");
  assert.equal(effortOnly.effort, "low");
  assert.equal(effortOnly.effortExplicit, true);

  const variantSlug = parseCommand("/model gemini-4-hydrogen-medium");
  assert.equal(variantSlug.type, "model");
  assert.equal(variantSlug.model, "gemini-4-hydrogen-medium");
  assert.equal(variantSlug.effort, "");
  assert.equal(variantSlug.effortExplicit, false);

  assert.equal(parseCommand("/model reset").reset, true);
  assert.equal(parseCommand("/模型 默认").reset, true);

  assert.match(parseCommand("/model --effort ultra").error, /Invalid effort/i);
  assert.match(parseCommand("/model --unknown foo").error, /Unknown option/i);
});
