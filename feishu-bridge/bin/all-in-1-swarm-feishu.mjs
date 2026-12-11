#!/usr/bin/env node
/**
 * CLI entrypoint for `all-in-1-swarm-feishu` — mobile Feishu IM bridge for all-in-1-swarm.
 * Zero npm dependencies — Node.js >= 20 built-ins only.
 *
 * Commands:
 *   setup    Run the 1-step interactive Feishu setup wizard (QR login, bot & open_id detection, settings)
 *   start    Start the real-time Feishu IM listener (`lark-cli event consume im.message.receive_v1`)
 *   status   Show config readiness, local `agy` sessions, and `lark-cli` bus status (JSON)
 *   doctor   Run live `lark-cli doctor` + `event consume --dry-run` + send dry-run + config checks
 *   help     Print CLI usage
 */

import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverSessions } from "../lib/agy.mjs";
import { FeishuBridge } from "../lib/bridge.mjs";
import { BRIDGE_VERSION, CLI_TIMEOUT_MS, loadConfig } from "../lib/config.mjs";
import { LarkClient } from "../lib/lark.mjs";
import { inspectAgyHeadlessSettings } from "../lib/setup-helpers.mjs";

function checkAgyExecutable(agyBin) {
  return new Promise((resolve) => {
    execFile(agyBin, ["--version"], { timeout: CLI_TIMEOUT_MS }, (err, stdout, stderr) => {
      if (err) {
        resolve({ ok: false, error: err.message || stderr.trim() || "agy unavailable" });
        return;
      }
      resolve({ ok: true, version: (stdout || stderr || "").trim().split("\n")[0] || "ok" });
    });
  });
}

function inspectEventBus(evStatus) {
  const apps = Array.isArray(evStatus?.apps) ? evStatus.apps : [];
  const busRunning = apps.some((a) => a?.running === true || a?.status === "running");
  const hasImConsumer = apps.some((a) =>
    (a?.consumers || []).some((c) => c?.event_key === "im.message.receive_v1")
  );
  return { busRunning, hasImConsumer, appCount: apps.length };
}

function printHelp() {
  process.stdout.write(
    `all-in-1-swarm-feishu v${BRIDGE_VERSION} — Feishu mobile IM bridge for all-in-1-swarm\n\n` +
      `Usage:\n` +
      `  all-in-1-swarm-feishu setup [--env <path>] [--skip-start] [--skip-agy-permissions]\n` +
      `  all-in-1-swarm-feishu start [--env <path>]\n` +
      `  all-in-1-swarm-feishu status [--env <path>]\n` +
      `  all-in-1-swarm-feishu doctor [--env <path>]\n` +
      `  all-in-1-swarm-feishu --version | --help\n\n` +
      `Environment:\n` +
      `  FEISHU_BRIDGE_ENV         Path to env file (default: ~/.config/feishu-bridge.env)\n` +
      `  FEISHU_ALLOWED_OPEN_IDS   Required comma-separated Feishu open_ids (ou_...)\n` +
      `  FEISHU_ALLOWED_CHAT_IDS   Optional comma-separated chat_ids (oc_...; required for groups)\n` +
      `  FEISHU_ALLOW_GROUPS       Allow group chats with @bot mention (default: false)\n` +
      `  FEISHU_BOT_OPEN_ID        Required when FEISHU_ALLOW_GROUPS=true (bot ou_...)\n` +
      `  FEISHU_DEFAULT_CWD        Default workspace directory for new sessions\n` +
      `  FEISHU_ALLOWED_WORKSPACES Comma-separated workspace roots for remote /cwd & /new --cwd\n` +
      `  AGY_HOME                  Antigravity CLI data dir (default: ~/.gemini/antigravity-cli)\n`
  );
}

function parseCliArgs(argv) {
  let command = "start";
  let envFile = "";
  const rest = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      return { command: "help", envFile: "", error: "" };
    }
    if (arg === "--version" || arg === "-v") {
      return { command: "version", envFile: "", error: "" };
    }
    if (arg === "--env") {
      if (i + 1 >= argv.length || !argv[i + 1] || argv[i + 1].startsWith("-")) {
        return { command: "error", envFile: "", error: "Missing path value after --env." };
      }
      envFile = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg.startsWith("--env=")) {
      const val = arg.slice("--env=".length);
      if (!val) {
        return { command: "error", envFile: "", error: "Missing path value after --env=." };
      }
      envFile = val;
      continue;
    }
    rest.push(arg);
  }

  if (rest.length > 0) {
    command = rest[0].toLowerCase();
  }
  return { command, envFile, error: "" };
}

async function runStatus(config) {
  const lark = new LarkClient({ larkBin: config.larkBin });
  let larkEventStatus = null;
  let larkEventError = null;
  try {
    larkEventStatus = await lark.eventStatus();
  } catch (err) {
    larkEventError = err.message;
  }

  const sessions = await discoverSessions({
    agyHome: config.agyHome,
    agyBin: config.agyBin,
    limit: 5,
    includeCliTitles: false,
  });

  const busInfo = inspectEventBus(larkEventStatus);
  const busOk = busInfo.busRunning && busInfo.hasImConsumer;
  const payload = {
    ok: config.errors.length === 0 && busOk,
    version: BRIDGE_VERSION,
    env_file_exists: Boolean(config.envFile && existsSync(config.envFile)),
    config_errors: config.errors,
    config_warnings: config.warnings,
    allowlist_open_ids_count: config.allowedOpenIds.length,
    allowlist_chat_ids_count: config.allowedChatIds.length,
    allow_groups: config.allowGroups,
    remote_workspace_switching: config.allowedWorkspaces.length > 0,
    busy_policy: config.busyPolicy,
    stream_briefs: config.streamBriefs,
    stream_steps: config.streamSteps,
    agy_print_timeout: config.agyPrintTimeout,
    resumable_sessions_found: sessions.length,
    lark_event_bus: larkEventStatus
      ? {
          ok: busOk,
          bus_running: busInfo.busRunning,
          im_consumer_active: busInfo.hasImConsumer,
          apps: busInfo.appCount,
        }
      : { ok: false, error: larkEventError },
  };
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
  process.exitCode = payload.ok ? 0 : 1;
}

async function runDoctor(config) {
  const lark = new LarkClient({ larkBin: config.larkBin });
  const checks = [];

  checks.push({
    name: "config_validation",
    ok: config.errors.length === 0,
    errors: config.errors,
    warnings: config.warnings,
  });

  const agyCheck = await checkAgyExecutable(config.agyBin);
  checks.push({
    name: "agy_binary",
    ...agyCheck,
  });

  const agySettingsPath =
    process.env.AGY_CLI_SETTINGS_FILE ||
    join(config.homeDir, ".gemini", "antigravity-cli", "settings.json");
  const agyPerms = inspectAgyHeadlessSettings(agySettingsPath);
  checks.push({
    name: "agy_headless_permissions",
    ok: true,
    configured: config.agyDangerouslySkipPermissions || agyPerms.configured,
    mode: config.agyDangerouslySkipPermissions
      ? "dangerously-skip-permissions"
      : agyPerms.configured
        ? "settings.json"
        : "unconfigured",
    settings_path: agyPerms.path,
    missing_mcp_rules: config.agyDangerouslySkipPermissions ? [] : agyPerms.missingMcpRules,
    note: config.agyDangerouslySkipPermissions
      ? "FEISHU_AGY_DANGEROUSLY_SKIP_PERMISSIONS=true"
      : agyPerms.configured
        ? "headless agy permissions configured in settings.json"
        : agyPerms.error ||
          "headless agy turns calling MCP tools may auto-deny; re-run `all-in-1-swarm-feishu setup` to configure ~/.gemini/antigravity-cli/settings.json",
  });

  try {
    const doc = await lark.doctor();
    checks.push({
      name: "lark_doctor",
      ok: Boolean(doc?.ok),
      checks_count: Array.isArray(doc?.checks) ? doc.checks.length : 0,
    });
  } catch (err) {
    checks.push({ name: "lark_doctor", ok: false, error: err.message });
  }

  try {
    const dry = await lark.eventDryRun("im.message.receive_v1");
    const status = dry?.data?.decision?.status || "unknown";
    checks.push({
      name: "im_message_receive_v1",
      ok: status === "ready",
      status,
    });
  } catch (err) {
    checks.push({ name: "im_message_receive_v1", ok: false, error: err.message });
  }

  try {
    const sendDry = await lark.dryRunSendCard();
    checks.push({
      name: "im_messages_send_dry_run",
      ok: Boolean(sendDry?.ok),
    });
  } catch (err) {
    checks.push({ name: "im_messages_send_dry_run", ok: false, error: err.message });
  }

  try {
    const evStatus = await lark.eventStatus();
    const busInfo = inspectEventBus(evStatus);
    // Pre-start doctor succeeds even if the local event bus has not been started yet
    // (`all-in-1-swarm-feishu start` spawns `event consume`, which starts the bus on demand).
    checks.push({
      name: "lark_event_bus",
      ok: true,
      bus_running: busInfo.busRunning,
      im_consumer_active: busInfo.hasImConsumer,
      apps: busInfo.appCount,
      note: busInfo.busRunning
        ? "bus running"
        : "bus not started yet (starts automatically when running `all-in-1-swarm-feishu start`)",
    });
  } catch (err) {
    checks.push({ name: "lark_event_bus", ok: false, error: err.message });
  }

  const allOk = checks.every((c) => c.ok);
  process.stdout.write(
    JSON.stringify({ ok: allOk, version: BRIDGE_VERSION, checks }, null, 2) + "\n"
  );
  process.exitCode = allOk ? 0 : 1;
}

async function runStart(config) {
  if (config.errors.length > 0) {
    for (const err of config.errors) {
      process.stderr.write(`Error: ${err}\n`);
    }
    process.stderr.write(
      `Run \`all-in-1-swarm-feishu setup\` (or \`./setup_feishu.sh\`) to configure ~/.config/feishu-bridge.env interactively.\n`
    );
    process.exitCode = 1;
    return;
  }

  const bridge = new FeishuBridge(config);

  const shutdown = async (sig) => {
    process.stderr.write(`\nReceived ${sig}; stopping Feishu bridge...\n`);
    await bridge.stop();
  };

  process.once("SIGINT", () => {
    shutdown("SIGINT").catch(() => {});
  });
  process.once("SIGTERM", () => {
    shutdown("SIGTERM").catch(() => {});
  });

  try {
    await bridge.start();
  } catch (err) {
    process.stderr.write(`Fatal: ${err?.message || err}\n`);
    await bridge.stop().catch(() => {});
    process.exitCode = 1;
  }
}

function findSetupScript() {
  const binDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(binDir, "..", "setup_feishu.sh"),
    resolve(binDir, "..", "..", "setup_feishu.sh"),
  ];
  return candidates.find((p) => existsSync(p)) || "";
}

function runSetup(rawArgs) {
  const setupScript = findSetupScript();
  if (!setupScript) {
    process.stderr.write("Error: setup_feishu.sh not found. Re-run ./install.sh from the repository.\n");
    process.exitCode = 1;
    return Promise.resolve();
  }
  return new Promise((resolvePromise) => {
    const child = spawn("bash", [setupScript, ...rawArgs], {
      stdio: "inherit",
      env: process.env,
    });
    child.on("error", (err) => {
      process.stderr.write(`Fatal: failed to launch setup_feishu.sh: ${err.message}\n`);
      process.exitCode = 1;
      resolvePromise();
    });
    child.on("close", (code, signal) => {
      if (signal) {
        process.exitCode = 1;
      } else {
        process.exitCode = code ?? 0;
      }
      resolvePromise();
    });
  });
}

async function main() {
  const rawArgv = process.argv.slice(2);
  if (rawArgv[0] && rawArgv[0].toLowerCase() === "setup") {
    await runSetup(rawArgv.slice(1));
    return;
  }

  const { command, envFile, error } = parseCliArgs(rawArgv);
  if (error) {
    process.stderr.write(`Error: ${error}\n`);
    process.exitCode = 2;
    return;
  }
  if (command === "help") {
    printHelp();
    return;
  }
  if (command === "version") {
    process.stdout.write(`${BRIDGE_VERSION}\n`);
    return;
  }

  const config = loadConfig({
    envFile: envFile || undefined,
    requireAllowlist: command === "start" || command === "doctor" || command === "status",
  });

  if (command === "status") {
    await runStatus(config);
    return;
  }
  if (command === "doctor") {
    await runDoctor(config);
    return;
  }
  if (command === "start") {
    await runStart(config);
    return;
  }

  process.stderr.write(`Unknown command: ${command}\n\n`);
  printHelp();
  process.exitCode = 2;
}

main().catch((err) => {
  process.stderr.write(`Fatal: ${err?.message || err}\n`);
  process.exitCode = 1;
});
