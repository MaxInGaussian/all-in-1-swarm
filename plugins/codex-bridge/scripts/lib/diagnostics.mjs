import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PROBE_TIMEOUT_SEC, truncateText, runProcess } from "./process.mjs";
import { catalog, binaries, resolveCodexBin, readCachedCodexModels } from "./capabilities.mjs";

export function parseCodexJsonl(stdout) {
  let threadId = null;
  const agentMessages = [];
  const commands = [];
  const filesChanged = [];
  const errors = [];
  let usage = null;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let evt;
    try {
      evt = JSON.parse(line);
      if (!evt?.type) throw new Error();
    } catch {
      errors.push("INVALID_VENDOR_RESPONSE");
      continue;
    }

    if (evt.type === "thread.started" && evt.thread_id) {
      threadId = evt.thread_id;
    } else if (evt.type === "turn.completed" && evt.usage) {
      usage = evt.usage;
    } else if (evt.type === "error" || evt.type === "turn.failed") {
      errors.push(evt.message || evt.error?.message || JSON.stringify(evt));
    } else if (evt.type === "item.completed" && evt.item) {
      const item = evt.item;
      if (item.type === "agent_message" && typeof item.text === "string") {
        agentMessages.push(item.text);
      } else if (item.type === "command_execution") {
        commands.push({
          command: item.command || "",
          exit_code: item.exit_code ?? null,
          status: item.status || "",
        });
      } else if (item.type === "file_change" && Array.isArray(item.changes)) {
        for (const ch of item.changes) {
          filesChanged.push(`${ch.kind || "edit"}: ${ch.path || ""}`);
        }
      }
    }
  }

  return { threadId, agentMessages, commands, filesChanged, errors, usage };
}

export function formatCodexResult({ parsed, lastMessageFile, proc, cwd }) {
  let finalMessage = "";
  if (lastMessageFile && existsSync(lastMessageFile)) {
    try {
      finalMessage = readFileSync(lastMessageFile, "utf8").trim();
    } catch {}
  }
  if (!finalMessage && parsed.agentMessages.length > 0) {
    finalMessage = parsed.agentMessages[parsed.agentMessages.length - 1].trim();
  }

  const stderrLines = proc.stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.includes("failed to refresh available models"));

  if (!finalMessage || !proc.stdout.trim()) parsed.errors.push(proc.stdout.trim() ? "INVALID_VENDOR_RESPONSE" : "EMPTY_RESULT");
  const ok = !proc.timedOut && proc.exitCode === 0 && parsed.errors.length === 0;

  const payload = {
    ok,
    cwd,
    thread_id: parsed.threadId,
    exit_code: proc.exitCode,
    timed_out: proc.timedOut,
    final_message: truncateText(finalMessage),
    commands_run: parsed.commands.slice(-20),
    files_changed: [...new Set(parsed.filesChanged)].slice(0, 100),
    usage: parsed.usage,
  };

  if (parsed.errors.length > 0) {
    payload.errors = parsed.errors;
  }
  if (!ok && stderrLines.length > 0) {
    payload.stderr_tail = truncateText(stderrLines.slice(-25).join("\n"), 4000);
  }
  if (!ok && !finalMessage && proc.stdout.trim()) {
    payload.raw_stdout_tail = truncateText(proc.stdout.trim(), 4000);
  }

  return {
    isError: !ok,
    text: JSON.stringify(payload, null, 2),
  };
}

export async function handleCodexStatus() {
  const bin = resolveCodexBin();
  const version=runProcess(bin, ["--version"], { cwd: homedir(), timeoutSec: PROBE_TIMEOUT_SEC });
  const [ver, login, models, alternatives] = await Promise.all([
    version,
    runProcess(bin, ["login", "status"], { cwd: homedir(), timeoutSec: PROBE_TIMEOUT_SEC }),
    catalog(version),
    Promise.all(binaries().slice(1,5).map(async path => ({path, version:
      (await runProcess(path,["--version"],{cwd:homedir(),timeoutSec:3})).stdout.trim()}))),
  ]);
  const statusText = (login.stdout || login.stderr).trim();
  const loggedIn =
    ver.exitCode === 0 &&
    login.exitCode === 0 &&
    /logged in (?:using|with) ChatGPT/i.test(statusText) &&
    !/not logged in/i.test(statusText);

  return {
    isError: ver.exitCode !== 0,
    text: JSON.stringify(
      {
        codex_bin: bin,
        version: ver.stdout.trim() || ver.stderr.trim(),
        logged_in: loggedIn,
        login_status: statusText,
        available_models: models, alternatives, version_conflict: alternatives.some(x => x.version && x.version !== ver.stdout.trim()),
      },
      null,
      2
    ),
  };
}
