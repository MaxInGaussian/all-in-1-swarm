/**
 * Real-time `agy --output-format=stream-json` activity tracker & formatter for Feishu Live Dashboard cards.
 * - Maps `step_update` tool events into Antigravity-App-style one-line progress items
 *   (e.g. `Analyzed live_progress.log #L1-5`, `Ran check processes, CLI logs...`).
 * - Tracks `update_focus` / `update_steps` and mid-turn `agent_response` progress notes.
 * - Keeps backgrounded `run_command` tasks alive with elapsed timer + safe, redacted tail of
 *   the task's own log file inside `<agyHome>/brain/<cid>/.system_generated/tasks/`.
 * - Zero npm dependencies — Node.js >= 20 built-ins only.
 */

import { closeSync, existsSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { formatDuration, truncateUtf8 } from "./cards.mjs";

export const DEFAULT_MAX_ACTIVITY_ROWS = 12;
const TASK_LOG_TAIL_BYTES = 4096;
const MAX_LINE_TEXT_BYTES = 140;
const MAX_LOG_TAIL_BYTES = 96;

const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_SINGLE_RE = /\x1b[@-Z\\-_]/g;

const BG_TASK_ID_RE = /Tool is running as a background task with task id:\s*([^\s\r\n]+)/i;
const BG_TASK_LOG_RE = /Task logs are available at:\s*(?:file:\/\/)?([^\s\r\n]+)/i;
const TASK_STATUS_LINE_RE = /\bStatus:\s*(DONE|COMPLETED|FAILED|ERROR|KILLED|STOPPED|CANCELLED)\b/i;

const SECRET_PATTERNS = [
  [/(--(?:[\w-]+-)?(?:token|secret|password|passwd|api[-_]key)(?:\s+|=))(?:"[^"]*"|'[^']*'|\S+)/gi, "$1[REDACTED]"],
  [/\b(?:sk-(?:ant-|proj-|cp-|live-|test-)?[A-Za-z0-9_-]{8,})\b/g, "[REDACTED]"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{16,})\b/g, "[REDACTED]"],
  [/\b(?:xox[baprs]-[A-Za-z0-9-]{10,})\b/g, "[REDACTED]"],
  [/\b(?:AIza[0-9A-Za-z_-]{20,})\b/g, "[REDACTED]"],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]"],
  [
    /\b([A-Za-z0-9_]*(?:API_KEY|ACCESS_KEY|SECRET_KEY|AUTH_TOKEN|BOT_TOKEN|APP_SECRET|TOKEN|SECRET|PASSWORD|PASSWD)\s*[:=]\s*["']?)[^\s"'&,;]{4,}(["']?)/gi,
    "$1[REDACTED]$2",
  ],
  [/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[REDACTED]@"],
];

export function stripAnsi(raw) {
  const text = String(raw ?? "")
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_SINGLE_RE, "");
  // Keep only the last carriage-return frame on each line (handles progress spinners).
  return text
    .split("\n")
    .map((line) => {
      const parts = line.split("\r");
      for (let i = parts.length - 1; i >= 0; i -= 1) {
        if (parts[i].trim()) return parts[i];
      }
      return "";
    })
    .join("\n");
}

export function redactSecrets(raw) {
  let out = String(raw ?? "");
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function collapseWhitespace(raw) {
  return String(raw ?? "").replace(/\s+/g, " ").trim();
}

function sanitizeInline(raw, maxBytes = MAX_LINE_TEXT_BYTES) {
  const cleaned = collapseWhitespace(redactSecrets(stripAnsi(raw)));
  return truncateUtf8(cleaned, maxBytes);
}

function formatLineRange(startLine, endLine) {
  const s = Number(startLine);
  const e = Number(endLine);
  const hasStart = Number.isFinite(s) && s > 0;
  const hasEnd = Number.isFinite(e) && e > 0;
  if (hasStart && hasEnd) {
    return s === e ? `#L${s}` : `#L${s}-${e}`;
  }
  if (hasStart) return `#L${s}+`;
  if (hasEnd) return `#L1-${e}`;
  return "";
}

export function formatShortPath(inputPath, cwd = "") {
  const raw = String(inputPath || "").trim();
  if (!raw) return "";
  const normalized = raw.replace(/\\/g, "/");
  const base = basename(normalized);
  if (base && base !== "/" && base !== ".") {
    return truncateUtf8(base, 64);
  }
  if (cwd && isAbsolute(raw)) {
    const rel = relative(cwd, raw);
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
      return truncateUtf8(rel, 64);
    }
  }
  return truncateUtf8(normalized, 64);
}

function extractUrlHost(rawUrl) {
  try {
    const u = new URL(String(rawUrl || "").trim());
    return u.host || truncateUtf8(String(rawUrl || ""), 48);
  } catch {
    return truncateUtf8(String(rawUrl || "").trim(), 48);
  }
}

function formatStepDuration(seconds) {
  const val = Number(seconds);
  if (!Number.isFinite(val) || val < 0.1) return "";
  if (val < 10) return `${val.toFixed(1)}s`;
  return formatDuration(Math.round(val));
}

const PRIORITY_CMD_RE =
  /\b(?:all-in-1-swarm-evolve|all-in-1-swarm|codex-bridge|coding-bridge|eval_adapter|hdw\.py|pytest|unittest|vitest|jest)\b/;
const TRIVIAL_TAIL_CMD_RE = /^(?:echo|printf|true|false|pwd|ls|exit|:)\b/;

function splitChainedCommands(rawCmd) {
  const lines = String(rawCmd || "").split(/\r?\n/);
  const filteredLines = [];
  let heredocEnd = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (heredocEnd !== null) {
      if (trimmed === heredocEnd) heredocEnd = null;
      continue;
    }
    if (!trimmed || trimmed.startsWith("#")) continue;
    filteredLines.push(trimmed);
    const hdMatch = trimmed.match(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*(?:$|&&|\|\||;)/);
    if (hdMatch) {
      heredocEnd = hdMatch[1];
    }
  }

  const joined = filteredLines.join(" ; ");
  const segments = [];
  let current = "";
  let quote = null;
  let escaped = false;
  for (let i = 0; i < joined.length; i += 1) {
    const ch = joined[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    const two = joined.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      if (current.trim()) segments.push(current.trim());
      current = "";
      i += 1;
      continue;
    }
    if (ch === ";") {
      if (current.trim()) segments.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function selectDisplayCommand(cmdLine) {
  const segments = splitChainedCommands(cmdLine);
  if (segments.length <= 1) {
    return cmdLine.split(/\r?\n/).find((l) => l.trim()) || cmdLine;
  }
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    if (PRIORITY_CMD_RE.test(segments[i])) return segments[i];
  }
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    if (!TRIVIAL_TAIL_CMD_RE.test(segments[i])) return segments[i];
  }
  return segments[segments.length - 1];
}

function formatCommandSummary(params) {
  const rawSummary = collapseWhitespace(params?.toolSummary || params?.ToolSummary || "");
  if (rawSummary) {
    const safeSummary = sanitizeInline(rawSummary, 96);
    const strippedRun = safeSummary.replace(/^(?:ran|run|running)\s+/i, "");
    const lowered = strippedRun
      ? strippedRun.charAt(0).toLowerCase() + strippedRun.slice(1)
      : safeSummary;
    return {
      activeText: `Running ${lowered}`,
      doneText: `Ran ${lowered}`,
    };
  }
  const cmdLine = String(params?.CommandLine || params?.command || "").trim();
  if (!cmdLine) {
    return { activeText: "Running command", doneText: "Ran command" };
  }
  const selected = selectDisplayCommand(cmdLine);
  const safeCmd = sanitizeInline(selected, 72).replace(/`/g, "'");
  return {
    activeText: `Running \`${safeCmd}\``,
    doneText: `Ran \`${safeCmd}\``,
  };
}

function pluralize(count, singular, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

/**
 * Formats a `step_update` tool payload into normalized activity metadata.
 */
export function describeToolStep(step, { cwd = "" } = {}) {
  const toolName = String(step?.tool_name || step?.tool_info?.name || "").trim();
  const params =
    step?.tool_info?.parameters && typeof step.tool_info.parameters === "object"
      ? step.tool_info.parameters
      : {};

  switch (toolName) {
    case "read_file":
    case "view_file": {
      const target = formatShortPath(params.Path || params.AbsolutePath || params.path, cwd) || "file";
      const range = formatLineRange(params.StartLine, params.EndLine);
      const suffix = range ? `${target} ${range}` : target;
      return {
        category: "read",
        activeText: `Analyzing ${suffix}`,
        doneText: `Analyzed ${suffix}`,
      };
    }

    case "edit_file":
    case "replace_file_content":
    case "multi_replace_file_content":
    case "sed_file":
    case "notebook_edit": {
      const target =
        formatShortPath(params.Path || params.TargetFile || params.path, cwd) || "file";
      return {
        category: "edit",
        activeText: `Editing ${target}`,
        doneText: `Edited ${target}`,
      };
    }

    case "write_file":
    case "write_to_file": {
      const target =
        formatShortPath(params.Path || params.TargetFile || params.path, cwd) || "file";
      const isCreate = params.Overwrite !== true && params.Append !== true;
      return {
        category: "edit",
        activeText: isCreate ? `Creating ${target}` : `Writing ${target}`,
        doneText: isCreate ? `Created ${target}` : `Updated ${target}`,
      };
    }

    case "grep_search": {
      const query = sanitizeInline(params.Query || params.query || "", 48);
      const where = formatShortPath(params.SearchPath || params.path, cwd);
      const target = query
        ? where
          ? `"${query}" in ${where}`
          : `"${query}"`
        : where || "codebase";
      return {
        category: "read",
        activeText: `Searching ${target}`,
        doneText: `Searched ${target}`,
      };
    }

    case "find_by_name": {
      const pattern = sanitizeInline(params.Pattern || params.pattern || "", 48);
      const where = formatShortPath(params.SearchDirectory || params.path, cwd);
      const target = pattern || where || "files";
      return {
        category: "read",
        activeText: `Finding ${target}`,
        doneText: `Found ${target}`,
      };
    }

    case "list_dir": {
      const dir = formatShortPath(params.DirectoryPath || params.path, cwd) || "directory";
      return {
        category: "read",
        activeText: `Listing ${dir}`,
        doneText: `Listed ${dir}`,
      };
    }

    case "run_command": {
      const { activeText, doneText } = formatCommandSummary(params);
      return {
        category: "command",
        activeText,
        doneText,
      };
    }

    case "call_mcp_tool": {
      const server = sanitizeInline(params.ServerName || "", 40);
      const tool = sanitizeInline(params.ToolName || "", 48);
      const label = server && tool ? `${server}/${tool}` : tool || server || "MCP tool";
      return {
        category: "mcp",
        activeText: `Calling ${label}`,
        doneText: `Called ${label}`,
      };
    }

    case "list_resources":
    case "read_resource": {
      const server = sanitizeInline(params.ServerName || "MCP", 40);
      return {
        category: "mcp",
        activeText: `Reading ${server} resource`,
        doneText: `Read ${server} resource`,
      };
    }

    case "search_web": {
      const q = sanitizeInline(params.query || params.Query || "", 60);
      return {
        category: "web",
        activeText: q ? `Searching web "${q}"` : "Searching web",
        doneText: q ? `Searched web "${q}"` : "Searched web",
      };
    }

    case "read_url_content":
    case "open_browser_url":
    case "browser_subagent": {
      const host = params.Url || params.url ? extractUrlHost(params.Url || params.url) : "";
      return {
        category: "web",
        activeText: host ? `Browsing ${host}` : "Using browser",
        doneText: host ? `Browsed ${host}` : "Used browser",
      };
    }

    case "swarm": {
      const action = String(params.action || "").trim().toLowerCase();
      const name = sanitizeInline(params.name || "", 32);
      const title = sanitizeInline(params.title || "", 48);
      if (action === "add") {
        return {
          category: "agent",
          activeText: name ? `Spawning @${name}` : "Spawning swarm worker",
          doneText: name ? `Spawned @${name}` : "Spawned swarm worker",
        };
      }
      if (action === "kill") {
        return {
          category: "agent",
          activeText: name ? `Stopping @${name}` : "Stopping swarm worker",
          doneText: name ? `Stopped @${name}` : "Stopped swarm worker",
        };
      }
      if (action === "title") {
        return {
          category: "agent",
          activeText: title ? `Naming swarm "${title}"` : "Naming swarm",
          doneText: title ? `Named swarm "${title}"` : "Named swarm",
        };
      }
      return {
        category: "agent",
        activeText: action ? `Swarm ${action}` : "Updating swarm",
        doneText: action ? `Swarm ${action}` : "Updated swarm",
      };
    }

    case "invoke_subagent": {
      const role = sanitizeInline(params.Role || params.TypeName || "subagent", 48);
      return {
        category: "agent",
        activeText: `Launching ${role}`,
        doneText: `Launched ${role}`,
      };
    }

    case "run_workflow": {
      const desc = sanitizeInline(
        params.Description || formatShortPath(params.ScriptPath, cwd) || "workflow",
        60
      );
      return {
        category: "agent",
        activeText: `Running workflow: ${desc}`,
        doneText: `Ran workflow: ${desc}`,
      };
    }

    case "manage_task": {
      const action = String(params.Action || "").trim().toLowerCase();
      if (action === "kill") {
        return {
          category: "command",
          activeText: "Stopping background task",
          doneText: "Stopped background task",
        };
      }
      if (action === "send_input") {
        return {
          category: "command",
          activeText: "Sending input to task",
          doneText: "Sent input to task",
        };
      }
      return {
        category: "command",
        activeText: "Checking background task",
        doneText: "Checked background task",
      };
    }

    case "generate_image": {
      return {
        category: "edit",
        activeText: "Generating image",
        doneText: "Generated image",
      };
    }

    default: {
      const safeName = sanitizeInline(toolName || "tool", 48);
      return {
        category: "other",
        activeText: `Running ${safeName}`,
        doneText: `Ran ${safeName}`,
      };
    }
  }
}

/**
 * Safely reads the last meaningful, redacted line from a background task's own log file.
 * Enforces strict `realpath` containment under `<agyHome>/brain/<conversationId>/.system_generated/tasks/`
 * and refuses symlinks.
 */
export function readSafeTaskLogTail(logPath, { agyHome = "", conversationId = "" } = {}) {
  if (!logPath || !agyHome || !conversationId) return "";
  try {
    const tasksDir = join(agyHome, "brain", conversationId, ".system_generated", "tasks");
    if (!existsSync(tasksDir)) return "";
    if (lstatSync(tasksDir).isSymbolicLink()) return "";
    const realTasksDir = realpathSync(tasksDir);

    const resolved = resolve(String(logPath).replace(/^file:\/\//i, ""));
    if (!existsSync(resolved)) return "";
    const lst = lstatSync(resolved);
    if (lst.isSymbolicLink() || !lst.isFile()) return "";
    const realLog = realpathSync(resolved);
    const rel = relative(realTasksDir, realLog);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return "";

    const st = statSync(realLog);
    if (st.size <= 0) return "";
    const readSize = Math.min(st.size, TASK_LOG_TAIL_BYTES);
    const startOffset = Math.max(0, st.size - readSize);
    const buf = Buffer.alloc(readSize);
    const fd = openSync(realLog, "r");
    try {
      readSync(fd, buf, 0, readSize, startOffset);
    } finally {
      closeSync(fd);
    }

    const cleaned = stripAnsi(buf.toString("utf8"));
    const lines = cleaned.split("\n");
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const candidate = collapseWhitespace(lines[i]);
      if (!candidate) continue;
      // Skip pure divider lines or tiny spinner artifacts.
      if (/^[-=_.*#|\\/\s]+$/.test(candidate)) continue;
      if (candidate.length < 2) continue;
      return sanitizeInline(candidate, MAX_LOG_TAIL_BYTES);
    }
    return "";
  } catch {
    return "";
  }
}

export class TurnActivityTracker {
  constructor({
    agyHome = "",
    conversationId = "",
    cwd = "",
    maxRows = DEFAULT_MAX_ACTIVITY_ROWS,
    now = () => Date.now(),
    readTaskLogTail = readSafeTaskLogTail,
  } = {}) {
    this.agyHome = agyHome;
    this.conversationId = conversationId;
    this.cwd = cwd;
    this.maxRows = Math.max(1, Number(maxRows) || DEFAULT_MAX_ACTIVITY_ROWS);
    this.now = now;
    this.readTaskLogTail = readTaskLogTail;

    this.entries = [];
    this.entriesByStep = new Map();
    this.bgTasksById = new Map();
    this.responseBuffers = new Map();
    this.focusText = "";
    this.stepsSummary = "";
    this.counts = {
      read: 0,
      edit: 0,
      command: 0,
      mcp: 0,
      web: 0,
      agent: 0,
      other: 0,
      note: 0,
    };
  }

  setConversationId(cid) {
    if (cid && !this.conversationId) {
      this.conversationId = cid;
    }
  }

  /**
   * Ingests a single `step_update` object from `agy --output-format=stream-json`.
   * Returns `true` when visible activity state changed.
   */
  ingestStep(step) {
    if (!step || typeof step !== "object") return false;
    if (step.conversation_id && !this.conversationId) {
      this.conversationId = step.conversation_id;
    }

    const stepType = String(step.step_type || "").toLowerCase();
    const stateRaw = String(step.state || "").toUpperCase();
    const stepIndex = Number.isInteger(step.step_index) ? step.step_index : null;

    if (stepType === "user_input") return false;

    if (stepType === "agent_response") {
      return this.#ingestAgentResponse(step, stepIndex, stateRaw);
    }

    const toolName = String(step.tool_name || step.tool_info?.name || "").trim();
    if (!toolName) return false;

    const params =
      step.tool_info?.parameters && typeof step.tool_info.parameters === "object"
        ? step.tool_info.parameters
        : {};

    if (toolName === "update_focus") {
      const nextFocus = sanitizeInline(params.focus || "", 120);
      if (nextFocus && nextFocus !== this.focusText) {
        this.focusText = nextFocus;
        return true;
      }
      return false;
    }

    if (toolName === "update_steps") {
      const summary = this.#formatStepsSummary(params.steps);
      if (summary && summary !== this.stepsSummary) {
        this.stepsSummary = summary;
        return true;
      }
      return false;
    }

    // Track `manage_task` transitions on known background tasks.
    if (toolName === "manage_task" && stateRaw === "DONE") {
      this.#reconcileManageTask(params, step.tool_info?.output);
    }

    const described = describeToolStep(step, { cwd: this.cwd });
    let entry = stepIndex !== null ? this.entriesByStep.get(stepIndex) : null;
    const nowMs = this.now();

    if (!entry) {
      entry = {
        id: stepIndex !== null ? `step-${stepIndex}` : `anon-${this.entries.length + 1}`,
        stepIndex,
        toolName,
        category: described.category,
        activeText: described.activeText,
        doneText: described.doneText,
        state: "active",
        startedAt: nowMs,
        durationSeconds: null,
        taskId: "",
        logPath: "",
        lastLogLine: "",
      };
      this.entries.push(entry);
      if (stepIndex !== null) {
        this.entriesByStep.set(stepIndex, entry);
      }
      this.counts[described.category] = (this.counts[described.category] || 0) + 1;
    } else {
      entry.activeText = described.activeText;
      entry.doneText = described.doneText;
    }

    if (stateRaw === "ERROR" || stateRaw === "FAILED" || stateRaw === "DENIED") {
      entry.state = "error";
      if (typeof step.duration_seconds === "number") {
        entry.durationSeconds = step.duration_seconds;
      }
      return true;
    }

    if (stateRaw === "DONE" || stateRaw === "COMPLETED") {
      const outputText = String(step.tool_info?.output || "");
      if (toolName === "run_command") {
        const bgMatch = outputText.match(BG_TASK_ID_RE);
        if (bgMatch) {
          const taskId = bgMatch[1].trim();
          const logMatch = outputText.match(BG_TASK_LOG_RE);
          entry.state = "background";
          entry.taskId = taskId;
          entry.logPath = logMatch ? logMatch[1].trim() : "";
          this.bgTasksById.set(taskId, entry);
          return true;
        }
      }

      entry.state = "done";
      if (typeof step.duration_seconds === "number") {
        entry.durationSeconds = step.duration_seconds;
      }
      return true;
    }

    entry.state = "active";
    return true;
  }

  /**
   * Finalizes any remaining active/background entries when the `agy` turn completes.
   */
  finalize(finalStatus = "done") {
    const nowMs = this.now();
    const terminalState =
      finalStatus === "stopped"
        ? "stopped"
        : finalStatus === "error" || finalStatus === "timeout" || finalStatus === "blocked"
          ? "error"
          : "done";

    for (const entry of this.entries) {
      if (entry.state === "active" || entry.state === "background") {
        entry.state = terminalState;
        if (entry.durationSeconds === null) {
          entry.durationSeconds = Math.max(0, (nowMs - entry.startedAt) / 1000);
        }
      }
    }
  }

  #ingestAgentResponse(step, stepIndex, stateRaw) {
    const key = stepIndex !== null ? stepIndex : "__anon_resp__";
    const delta = typeof step.text_delta === "string" ? step.text_delta : "";
    if (delta) {
      const prev = this.responseBuffers.get(key) || "";
      this.responseBuffers.set(key, prev + delta);
    }

    if (stateRaw !== "DONE" && stateRaw !== "COMPLETED") {
      return false;
    }

    const fullText = (this.responseBuffers.get(key) || "").trim();
    this.responseBuffers.delete(key);
    if (!fullText) return false;

    const firstLine = fullText
      .split(/\r?\n/)
      .map((l) => l.replace(/^#+\s*/, "").replace(/^[-*]\s+/, "").trim())
      .find((l) => l.length > 0);
    if (!firstLine) return false;

    const snippet = sanitizeInline(firstLine, 110);
    if (!snippet) return false;

    let entry = stepIndex !== null ? this.entriesByStep.get(stepIndex) : null;
    if (!entry) {
      entry = {
        id: stepIndex !== null ? `resp-${stepIndex}` : `resp-${this.entries.length + 1}`,
        stepIndex,
        toolName: "agent_response",
        category: "note",
        activeText: snippet,
        doneText: snippet,
        state: "note",
        startedAt: this.now(),
        durationSeconds: null,
        taskId: "",
        logPath: "",
        lastLogLine: "",
      };
      this.entries.push(entry);
      if (stepIndex !== null) {
        this.entriesByStep.set(stepIndex, entry);
      }
      this.counts.note += 1;
      return true;
    }

    entry.doneText = snippet;
    return true;
  }

  #formatStepsSummary(steps) {
    if (!Array.isArray(steps) || steps.length === 0) return "";
    const total = steps.length;
    const done = steps.filter((s) => s?.status === "done").length;
    const inProgress = steps.find((s) => s?.status === "in_progress");
    if (inProgress?.title) {
      return `Step ${Math.min(done + 1, total)}/${total}: ${sanitizeInline(inProgress.title, 80)}`;
    }
    if (done === total) {
      return `Completed ${total}/${total} steps`;
    }
    return `${done}/${total} steps completed`;
  }

  #reconcileManageTask(params, output) {
    const action = String(params?.Action || "").trim().toLowerCase();
    const taskId = String(params?.TaskId || "").trim();
    if (!taskId) return;
    const target = this.bgTasksById.get(taskId);
    if (!target || target.state !== "background") return;

    if (action === "kill") {
      target.state = "stopped";
      target.durationSeconds = Math.max(0, (this.now() - target.startedAt) / 1000);
      return;
    }

    if (action === "status" && typeof output === "string") {
      const m = output.match(TASK_STATUS_LINE_RE);
      if (m) {
        const st = m[1].toUpperCase();
        target.state =
          st === "DONE" || st === "COMPLETED"
            ? "done"
            : st === "KILLED" || st === "STOPPED" || st === "CANCELLED"
              ? "stopped"
              : "error";
        target.durationSeconds = Math.max(0, (this.now() - target.startedAt) / 1000);
      }
    }
  }

  #buildHeaderSummary() {
    const parts = [];
    if (this.counts.read > 0) {
      parts.push(`Explored ${pluralize(this.counts.read, "file")}`);
    }
    if (this.counts.edit > 0) {
      parts.push(`edited ${pluralize(this.counts.edit, "file")}`);
    }
    if (this.counts.command > 0) {
      parts.push(`ran ${pluralize(this.counts.command, "command")}`);
    }
    if (this.counts.mcp > 0) {
      parts.push(`called ${pluralize(this.counts.mcp, "MCP tool")}`);
    }
    if (this.counts.web > 0) {
      parts.push(`searched web ${this.counts.web}×`);
    }
    if (this.counts.agent > 0) {
      parts.push(`dispatched ${pluralize(this.counts.agent, "agent")}`);
    }

    if (parts.length === 0) {
      const total = this.entries.length;
      if (total > 0) return `Activity (${pluralize(total, "step")})`;
      if (this.focusText) return truncateUtf8(this.focusText, 96);
      if (this.stepsSummary) return truncateUtf8(this.stepsSummary, 96);
      return "Activity";
    }

    const joined = parts.join(", ");
    return joined.charAt(0).toUpperCase() + joined.slice(1);
  }

  #formatEntryLine(entry, nowMs) {
    if (entry.state === "note") {
      return `💬 ${entry.doneText}`;
    }

    if (entry.state === "background") {
      const elapsedSec = Math.max(0, Math.floor((nowMs - entry.startedAt) / 1000));
      const tail = entry.logPath
        ? this.readTaskLogTail(entry.logPath, {
            agyHome: this.agyHome,
            conversationId: this.conversationId,
          })
        : "";
      if (tail) {
        entry.lastLogLine = tail;
      }
      const tailSuffix = entry.lastLogLine ? ` — ${entry.lastLogLine}` : "";
      return `⏳ ${entry.activeText} (bg · ${formatDuration(elapsedSec)})${tailSuffix}`;
    }

    if (entry.state === "active") {
      const elapsedSec = Math.max(0, Math.floor((nowMs - entry.startedAt) / 1000));
      const timeSuffix = elapsedSec >= 3 ? ` · ${formatDuration(elapsedSec)}` : "";
      return `🔄 ${entry.activeText}${timeSuffix}`;
    }

    if (entry.state === "error") {
      const dur = formatStepDuration(entry.durationSeconds);
      return `✗ ${entry.doneText}${dur ? ` · ${dur}` : ""}`;
    }

    if (entry.state === "stopped") {
      const dur = formatStepDuration(entry.durationSeconds);
      return `🛑 ${entry.doneText}${dur ? ` · ${dur}` : ""}`;
    }

    const dur = formatStepDuration(entry.durationSeconds);
    return `✓ ${entry.doneText}${dur ? ` · ${dur}` : ""}`;
  }

  /**
   * Produces a render-ready activity snapshot for `buildDashboardCard`.
   */
  getSnapshot({ status = "running", nowMs = this.now() } = {}) {
    const isRunning = status === "running" || status === "blocked";

    // Build visible window: keep all active/background entries pinned + last N completed entries
    // while preserving chronological order.
    const activeSet = new Set();
    const completedIndices = [];
    for (let i = 0; i < this.entries.length; i += 1) {
      const e = this.entries[i];
      if (e.state === "active" || e.state === "background") {
        activeSet.add(i);
      } else {
        completedIndices.push(i);
      }
    }

    const completedBudget = Math.max(0, this.maxRows - activeSet.size);
    const keptCompleted = new Set(
      completedBudget > 0 ? completedIndices.slice(-completedBudget) : []
    );
    const hiddenEarlierCount = Math.max(0, completedIndices.length - keptCompleted.size);

    const visibleIndices = [];
    for (let i = 0; i < this.entries.length; i += 1) {
      if (activeSet.has(i) || keptCompleted.has(i)) {
        visibleIndices.push(i);
      }
    }

    const lines = visibleIndices.map((idx) => this.#formatEntryLine(this.entries[idx], nowMs));

    // Determine top 1-line "current action" highlight while running.
    let currentLine = "";
    if (isRunning) {
      let latestActiveIdx = -1;
      for (let i = this.entries.length - 1; i >= 0; i -= 1) {
        if (this.entries[i].state === "active" || this.entries[i].state === "background") {
          latestActiveIdx = i;
          break;
        }
      }
      if (latestActiveIdx !== -1) {
        currentLine = this.#formatEntryLine(this.entries[latestActiveIdx], nowMs);
      } else if (this.focusText) {
        currentLine = `🔄 ${this.focusText}`;
      } else if (this.stepsSummary) {
        currentLine = `📋 ${this.stepsSummary}`;
      } else if (this.entries.length > 0) {
        currentLine = this.#formatEntryLine(this.entries[this.entries.length - 1], nowMs);
      }
    }

    const focusLine =
      this.focusText && this.stepsSummary
        ? `${this.stepsSummary} · ${this.focusText}`
        : this.focusText || this.stepsSummary || "";

    const hasActivity = Boolean(
      this.entries.length > 0 || this.focusText || this.stepsSummary
    );

    return {
      hasActivity,
      headerSummary: this.#buildHeaderSummary(),
      totalSteps: this.entries.length,
      hiddenEarlierCount,
      currentLine,
      focusLine,
      lines,
      expanded: isRunning,
    };
  }
}
