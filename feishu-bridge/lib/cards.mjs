/**
 * Mobile-first Feishu Interactive Card JSON 2.0 builders.
 * - Strict UTF-8 double-encoded payload cap (<= 24 KB default, well under Feishu's 30 KB limit).
 * - Codepoint-safe UTF-8 byte truncation (never splits surrogate pairs or multibyte chars).
 * - Status-first header color templates + provider/role badges (<= 3 text tags per card).
 */

import { basename } from "node:path";

const DEFAULT_MAX_CARD_BYTES = 24_576;
const MAX_ROSTER_ROWS = 6;
export const FINAL_CARD_RESPONSE_MAX_BYTES = 7_000;

const STATUS_STYLE = {
  running: { template: "wathet", emoji: "🐝", label: "RUNNING" },
  done: { template: "green", emoji: "✅", label: "DONE" },
  success: { template: "green", emoji: "✅", label: "DONE" },
  error: { template: "red", emoji: "❌", label: "ERROR" },
  failed: { template: "red", emoji: "❌", label: "ERROR" },
  blocked: { template: "orange", emoji: "⚠️", label: "ACTION NEEDED" },
  waiting_input: { template: "orange", emoji: "⚠️", label: "ACTION NEEDED" },
  timeout: { template: "orange", emoji: "⏱️", label: "TIMED OUT" },
  stopped: { template: "grey", emoji: "🛑", label: "STOPPED" },
};

const AGENT_THEMES = [
  { match: /^coordinator$/i, template: "indigo", emoji: "👑", tagColor: "indigo" },
  { match: /codex/i, template: "wathet", emoji: "⚡", tagColor: "wathet" },
  { match: /claude|anthropic/i, template: "orange", emoji: "🧠", tagColor: "orange" },
  { match: /grok|xai/i, template: "carmine", emoji: "🚀", tagColor: "carmine" },
  { match: /cursor/i, template: "wathet", emoji: "🎯", tagColor: "wathet" },
  { match: /glm|zhipu|zai/i, template: "blue", emoji: "🔷", tagColor: "blue" },
  { match: /minimax/i, template: "purple", emoji: "✨", tagColor: "purple" },
  { match: /deepseek/i, template: "turquoise", emoji: "🐋", tagColor: "turquoise" },
  { match: /kimi|moonshot/i, template: "violet", emoji: "🌙", tagColor: "violet" },
  { match: /qwen/i, template: "purple", emoji: "☁️", tagColor: "purple" },
  { match: /mimo/i, template: "orange", emoji: "🟠", tagColor: "orange" },
  { match: /hy4|hunyuan/i, template: "wathet", emoji: "🌊", tagColor: "wathet" },
  { match: /verifier|reviewer|audit/i, template: "green", emoji: "🛡️", tagColor: "green" },
  { match: /monitor/i, template: "grey", emoji: "📡", tagColor: "neutral" },
  { match: /research|web/i, template: "turquoise", emoji: "🔍", tagColor: "turquoise" },
];

export function getAgentTheme(agentName, entryText = "") {
  const name = String(agentName || "worker");
  const lower = String(entryText || "").toLowerCase();
  if (/\[approved/i.test(lower) || /\[done\]/i.test(lower)) {
    for (const item of AGENT_THEMES) {
      if (item.match.test(name)) {
        return { ...item, template: "green" };
      }
    }
    return { template: "green", emoji: "✅", tagColor: "green" };
  }
  if (/\b(?:error|failed|blocker|blocked|reject)\b/i.test(lower)) {
    for (const item of AGENT_THEMES) {
      if (item.match.test(name)) {
        return { ...item, template: "red" };
      }
    }
    return { template: "red", emoji: "⚠️", tagColor: "red" };
  }
  for (const item of AGENT_THEMES) {
    if (item.match.test(name)) return item;
  }
  return { template: "blue", emoji: "🐝", tagColor: "blue" };
}

/**
 * Semantic classification for board entries to avoid mobile notification spam:
 *   - "brief": coordinator assignment dumps (`kind === "brief"`)
 *   - "significant": `[done]`, `[APPROVED...]`, `@verifier`, errors, blockers, questions, user-addressed
 *   - "update": routine progress posts
 */
export function classifyBoardEntry(entry) {
  if (!entry || typeof entry !== "object") return "update";
  if (entry.kind === "brief") return "brief";
  const text = String(entry.text || "");
  if (
    /\[done\]/i.test(text) ||
    /\[approved/i.test(text) ||
    /\[ready-for-review\]/i.test(text) ||
    /\[stall\]/i.test(text) ||
    /@(?:verifier|coordinator|user|all)\b/i.test(text) ||
    /\b(?:blocker|blocked|error|failed|failure|critical|p0)\b/i.test(text) ||
    text.includes("?") ||
    text.includes("？")
  ) {
    return "significant";
  }
  return "update";
}

export function shouldEmitWorkerCard(entry, mode = "compact") {
  if (mode === "skip") return false;
  const kind = classifyBoardEntry(entry);
  if (mode === "full") return true;
  // compact (default for p2p): emit full thread cards only for significant milestones/findings.
  return kind === "significant";
}

/**
 * Truncate string strictly by UTF-8 byte length without splitting Unicode codepoints.
 */
export function truncateUtf8(str, maxBytes, suffix = "…") {
  const input = String(str ?? "");
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(input, "utf8") <= maxBytes) return input;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (maxBytes < suffixBytes) {
    // Strictly respect byte budget without splitting codepoints when maxBytes < suffixBytes.
    let used = 0;
    let out = "";
    for (const ch of input) {
      const chBytes = Buffer.byteLength(ch, "utf8");
      if (used + chBytes > maxBytes) break;
      out += ch;
      used += chBytes;
    }
    return out;
  }
  const budget = maxBytes - suffixBytes;
  if (budget === 0) return suffix;

  let used = 0;
  let out = "";
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (used + chBytes > budget) break;
    out += ch;
    used += chBytes;
  }
  return out + suffix;
}

/**
 * Measure the double-encoded envelope size sent to `im messages patch`:
 * `JSON.stringify({ content: JSON.stringify(card) })`.
 */
export function measurePatchEnvelopeBytes(card) {
  const serialized = JSON.stringify({ content: JSON.stringify(card) });
  return Buffer.byteLength(serialized, "utf8");
}

function makeHeader({ title, subtitle = "", template = "blue", tags = [] }) {
  const header = {
    title: {
      tag: "plain_text",
      content: truncateUtf8(title, 180),
    },
    template,
  };
  if (subtitle) {
    header.subtitle = {
      tag: "plain_text",
      content: truncateUtf8(subtitle, 160),
    };
  }
  const cleanTags = tags.filter((t) => t && t.text).slice(0, 3);
  if (cleanTags.length > 0) {
    header.text_tag_list = cleanTags.map((t) => ({
      tag: "text_tag",
      text: { tag: "plain_text", content: truncateUtf8(t.text, 32) },
      color: t.color || "neutral",
    }));
  }
  return header;
}

function makeCard({ header, elements }) {
  return {
    schema: "2.0",
    config: {
      wide_screen_mode: true,
      width_mode: "default",
    },
    header,
    body: {
      elements,
    },
  };
}

/**
 * Shrink markdown elements inside a Card 2.0 payload until its double-encoded
 * patch envelope fits safely under `maxCardBytes`.
 */
export function enforceCardBudget(card, maxCardBytes = DEFAULT_MAX_CARD_BYTES) {
  const effectiveMax = Math.min(Number(maxCardBytes) || DEFAULT_MAX_CARD_BYTES, DEFAULT_MAX_CARD_BYTES);
  if (measurePatchEnvelopeBytes(card) <= effectiveMax) return card;

  const cloned = JSON.parse(JSON.stringify(card));
  const elements = cloned?.body?.elements;
  if (Array.isArray(elements)) {
    const collectMarkdownNodes = () => {
      const nodes = [];
      for (const el of elements) {
        if (el?.tag === "markdown" && typeof el.content === "string") {
          nodes.push(el);
        } else if (el?.tag === "collapsible_panel" && Array.isArray(el.elements)) {
          for (const child of el.elements) {
            if (child?.tag === "markdown" && typeof child.content === "string") {
              nodes.push(child);
            }
          }
        }
      }
      return nodes;
    };

    // Phase 1: Iteratively trim the largest markdown element (including inside collapsible_panel) until within budget.
    for (let pass = 0; pass < 24 && measurePatchEnvelopeBytes(cloned) > effectiveMax; pass += 1) {
      let largestNode = null;
      let largestLen = 0;
      for (const node of collectMarkdownNodes()) {
        const b = Buffer.byteLength(node.content, "utf8");
        if (b > largestLen) {
          largestLen = b;
          largestNode = node;
        }
      }
      if (!largestNode || largestLen <= 64) break;
      const targetBytes = Math.max(48, Math.floor(largestLen * 0.6));
      largestNode.content = truncateUtf8(
        largestNode.content,
        targetBytes,
        "\n… *(truncated to fit Feishu card limit)*"
      );
    }

    // Phase 2: Drop trailing body elements if still over budget.
    while (elements.length > 1 && measurePatchEnvelopeBytes(cloned) > effectiveMax) {
      elements.pop();
    }
  }

  // Phase 3: Trim optional header metadata (tags, subtitle, title) if still over budget.
  if (measurePatchEnvelopeBytes(cloned) > effectiveMax && cloned.header) {
    delete cloned.header.text_tag_list;
  }
  if (measurePatchEnvelopeBytes(cloned) > effectiveMax && cloned.header?.subtitle) {
    delete cloned.header.subtitle;
  }
  if (measurePatchEnvelopeBytes(cloned) > effectiveMax && cloned.header?.title?.content) {
    cloned.header.title.content = truncateUtf8(cloned.header.title.content, 48);
  }

  // Phase 4: Absolute final guarantee — clamp remaining body markdown to exact fit.
  if (measurePatchEnvelopeBytes(cloned) > effectiveMax && Array.isArray(cloned?.body?.elements)) {
    cloned.body.elements = [{ tag: "markdown", content: "*(content truncated to fit card limit)*" }];
    if (measurePatchEnvelopeBytes(cloned) > effectiveMax) {
      cloned.body.elements[0].content = "";
    }
  }

  return cloned;
}

export function formatDuration(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m}m ${rem}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export function formatRelativeAge(timestampMs, nowMs = Date.now()) {
  if (!timestampMs) return "unknown";
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 60) return "just now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

function formatRosterLines(members = {}) {
  const entries = Object.entries(members || {}).filter(
    ([, m]) => m && typeof m === "object" && !m.killed
  );
  if (entries.length === 0) return "";

  entries.sort(([aName, a], [bName, b]) => {
    const aIsCoord = a.role === "coordinator";
    const bIsCoord = b.role === "coordinator";
    if (aIsCoord !== bIsCoord) return aIsCoord ? -1 : 1;
    return aName.localeCompare(bName);
  });

  const shown = entries.slice(0, MAX_ROSTER_ROWS);
  const lines = shown.map(([name, m]) => {
    const theme = getAgentTheme(name);
    const stateIcon =
      m.wake_mode === "working"
        ? "🔵 working"
        : m.phase === "RUNNING"
          ? "🟢 ready"
          : `⚪ ${String(m.phase || "idle").toLowerCase()}`;
    const model = m.model ? ` · \`${truncateUtf8(m.model, 28)}\`` : "";
    return `${theme.emoji} **@${name}** — ${stateIcon}${model}`;
  });
  if (entries.length > MAX_ROSTER_ROWS) {
    lines.push(`*+${entries.length - MAX_ROSTER_ROWS} more workers*`);
  }
  return lines.join("\n");
}

function formatStepMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${(ms / 1000).toFixed(1)}s`;
  return formatDuration(Math.floor(ms / 1000));
}

function buildEvolvePipelinePanel(evolve, { status = "running", nowMs = Date.now() } = {}) {
  const modeLabel = evolve.mode === "optimize" ? "Optimize" : "Evolve";
  const runShort = truncateUtf8(String(evolve.runId || ""), 18);
  const lp = evolve.liveProgress && typeof evolve.liveProgress === "object" ? evolve.liveProgress : null;
  const isInit = evolve.phase === "INITIALIZING" || lp?.stageGroup === "init";
  const roundLabel = isInit
    ? "Baseline Init"
    : evolve.maxRounds
      ? `Round ${(evolve.round ?? evolve.completedRounds ?? 0) + (lp?.currentStepId === "done" ? 0 : 1)}/${evolve.maxRounds}`
      : `Round ${(evolve.round ?? evolve.completedRounds ?? 0) + 1}`;

  const hasBaseline = Boolean(evolve.baseline?.admitted);
  const current=scoreOf(evolve,evolve.best);
  const scoreBadge=evolve.inspectOnly ? " · Inspect-only" : hasBaseline && current==null ? " · Best unavailable" : hasBaseline ? " · Best **"+(evolve.best?.tag || "C0")+"** "+(evolve.metric ?? "")+
    " "+scaled(current,evolve.scoreCoord)+" ("+scaled(current-(scoreOf(evolve,evolve.baseline) ?? 0),evolve.scoreCoord,true)+")" : "";

  const headerTitle = `🧬 **${modeLabel} Pipeline** · ${roundLabel} (\`${runShort}\`)${scoreBadge}`;

  const bodyLines = [];
  if (lp && Array.isArray(lp.steps) && lp.steps.length > 0) {
    lp.steps.forEach((step, idx) => {
      const icon =
        step.status === "done"
          ? "✅"
          : step.status === "in_progress"
            ? "🔄"
            : step.status === "failed"
              ? "❌"
              : "⬜";
      let timePart = "";
      if (step.status === "done" && step.durationMs !== null && step.durationMs !== undefined) {
        timePart = ` · ${formatStepMs(step.durationMs)}`;
      } else if (step.status === "in_progress" && step.startedAtMs > 0) {
        timePart = ` · ${formatStepMs(Math.max(0, nowMs - step.startedAtMs))}`;
      }
      const label = step.status === "in_progress" ? `**${truncateUtf8(step.label, 48)}**` : truncateUtf8(step.label, 48);
      const detail = step.detail ? ` — ${truncateUtf8(step.detail, 96)}` : "";
      bodyLines.push(`${icon} **${idx + 1}.** ${label}${detail}${timePart}`);
    });
    if (Array.isArray(lp.activeProposers) && lp.activeProposers.length > 0) {
      const pList = lp.activeProposers
        .slice(0, 4)
        .map((p) => `\`#${p.ordinal} ${truncateUtf8(p.proposer, 22)}\` (${p.intent || p.status})`)
        .join(" · ");
      bodyLines.push(`⚡ **Active Proposers:** ${pList}`);
    }
    if (lp.lastScoreLine) {
      bodyLines.push(`📊 ${truncateUtf8(lp.lastScoreLine, 140)}`);
    }
  } else {
    // Fallback structured view for legacy runs without live_progress.json
    const ticketPart =
      Array.isArray(evolve.activeTickets) && evolve.activeTickets.length > 1
        ? ` · ${evolve.activeTickets.length} parallel proposers`
        : evolve.activeTicket
          ? ` · Ticket #${evolve.activeTicket.ordinal + 1} (${evolve.activeTicket.status})`
          : "";
    bodyLines.push(
      `**Phase:** \`${evolve.phase || "ACTIVE"}\` · Admitted: ${evolve.totalAdmitted || 0} · Frontier: ${evolve.frontierCount || 0}${ticketPart}`
    );
    if (Array.isArray(evolve.best?.objectives) && evolve.best.objectives.length > 1) {
      bodyLines.push(
        `📊 **Objectives:** ${evolve.best.objectives.map((o) => `${o.id}=\`${o.display}\``).join(" · ")}`
      );
    }
  }

  return {
    tag: "collapsible_panel",
    expanded: status === "running" || status === "blocked",
    padding: "8px 12px 8px 12px",
    vertical_spacing: "4px",
    border: {
      color: isInit ? "wathet" : "indigo",
      corner_radius: "8px",
    },
    header: {
      title: {
        tag: "markdown",
        content: truncateUtf8(headerTitle, 180),
      },
      background_color: isInit ? "wathet" : "indigo",
      padding: "6px 10px 6px 10px",
      vertical_align: "center",
    },
    elements: [
      {
        tag: "markdown",
        content: bodyLines.join("\n"),
      },
    ],
  };
}

export function buildDashboardCard({
  group=false,
  status = "running",
  title = "",
  goal = null,
  conversationId = "",
  cwd = "",
  elapsedSec = 0,
  nowMs = Date.now(),
  members = {},
  latestEntry = null,
  evolve = null,
  activity = null,
  queuedCount = 0,
  permissionPrompt = "",
  note = "",
  maxCardBytes = DEFAULT_MAX_CARD_BYTES,
}) {
  if (group || evolve?.pathsHidden) {
    title="Swarm session";
    goal=activity=latestEntry=null;
    cwd=note="";
    members={};
    permissionPrompt=permissionPrompt ? "Approval required. Review the request locally." : "";
    if(evolve) evolve=groupSnapshot(evolve);
  }
  const style = STATUS_STYLE[status] || STATUS_STYLE.running;
  const shortId = conversationId ? conversationId.slice(0, 8) : "pending";
  const dirLabel = cwd ? basename(cwd) : "";

  const tags = [{ text: style.label, color: style.template === "grey" ? "neutral" : style.template }];
  if (conversationId) tags.push({ text: shortId, color: "neutral" });
  if (queuedCount > 0) tags.push({ text: `queued:${queuedCount}`, color: "orange" });

  const headerTitle = `${style.emoji} ${title || goal?.title || "all-in-1-swarm"}`;
  const subtitleParts = [];
  if (dirLabel) subtitleParts.push(`📁 ${dirLabel}`);
  subtitleParts.push(`⏱ ${formatDuration(elapsedSec)}`);

  const elements = [];

  if (goal?.line) {
    elements.push({
      tag: "markdown",
      content: `**Goal:** ${truncateUtf8(goal.line, 400)}`,
    });
  }

  if (permissionPrompt) {
    elements.push({
      tag: "markdown",
      content: `⚠️ **Waiting for approval / input:**\n${truncateUtf8(permissionPrompt, 600)}`,
    });
  }

  const hasActivity = Boolean(activity && activity.hasActivity);
  const rosterMd = formatRosterLines(members);
  if (rosterMd) {
    elements.push({
      tag: "markdown",
      content: `**Swarm Roster**\n${rosterMd}`,
    });
  } else if (status === "running" && hasActivity && activity.currentLine) {
    const focusPrefix =
      activity.focusLine && !activity.currentLine.includes(activity.focusLine)
        ? `🎯 **${truncateUtf8(activity.focusLine, 120)}**\n`
        : "";
    elements.push({
      tag: "markdown",
      content: `${focusPrefix}${truncateUtf8(activity.currentLine, 260)}`,
    });
  } else {
    elements.push({
      tag: "markdown",
      content:
        status === "running"
          ? "🐝 **Coordinator active** — waiting for Swarm board or response…"
          : `**Session:** \`${shortId}\``,
    });
  }

  if (rosterMd && status === "running" && hasActivity && activity.currentLine) {
    const focusPrefix =
      activity.focusLine && !activity.currentLine.includes(activity.focusLine)
        ? `🎯 **${truncateUtf8(activity.focusLine, 120)}**\n`
        : "";
    elements.push({
      tag: "markdown",
      content: `${focusPrefix}${truncateUtf8(activity.currentLine, 260)}`,
    });
  }

  if (evolve && typeof evolve === "object") {
    elements.push(buildEvolvePipelinePanel(evolve, { status, nowMs }));
  }

  if (hasActivity && Array.isArray(activity.lines) && activity.lines.length > 0) {
    const panelLines = [];
    if (activity.hiddenEarlierCount > 0) {
      const noun = activity.hiddenEarlierCount === 1 ? "step" : "steps";
      panelLines.push(`*… +${activity.hiddenEarlierCount} earlier ${noun}*`);
    }
    panelLines.push(...activity.lines);
    elements.push({
      tag: "collapsible_panel",
      expanded: Boolean(activity.expanded),
      padding: "6px 10px 6px 10px",
      vertical_spacing: "4px",
      border: {
        color: "grey",
        corner_radius: "6px",
      },
      header: {
        title: {
          tag: "markdown",
          content: `**${truncateUtf8(activity.headerSummary || "Activity", 140)}**`,
        },
        background_color: "grey",
        padding: "6px 10px 6px 10px",
        vertical_align: "center",
      },
      elements: [
        {
          tag: "markdown",
          content: panelLines.join("\n"),
        },
      ],
    });
  }

  if (latestEntry && latestEntry.text) {
    const theme = getAgentTheme(latestEntry.agent, latestEntry.text);
    const snippet = truncateUtf8(
      String(latestEntry.text).replace(/\s+/g, " ").trim(),
      280
    );
    elements.push({ tag: "hr" });
    elements.push({
      tag: "markdown",
      content: `**Latest Board (#${latestEntry.seq})**\n${theme.emoji} **@${latestEntry.agent}**: ${snippet}`,
    });
  }

  if (note) {
    elements.push({
      tag: "markdown",
      content: `> ${truncateUtf8(note, 300)}`,
    });
  }

  elements.push({ tag: "hr" });
  elements.push({
    tag: "markdown",
    content: "`/board` recent posts · `/status` details · `/stop` abort · `/new` fresh swarm",
  });

  const card = makeCard({
    header: makeHeader({
      title: headerTitle,
      subtitle: subtitleParts.join("  ·  "),
      template: style.template,
      tags,
    }),
    elements,
  });

  return enforceCardBudget(card, maxCardBytes);
}

export function buildWorkerEntryCard({
  entry,
  conversationId = "",
  members = {},
  maxCardBytes = DEFAULT_MAX_CARD_BYTES,
}) {
  const agent = String(entry?.agent || "worker");
  const seq = entry?.seq ?? "?";
  const text = String(entry?.text || "").trim();
  const theme = getAgentTheme(agent, text);
  const member = members?.[agent];
  const shortId = conversationId ? conversationId.slice(0, 8) : "";

  const tags = [{ text: `#${seq}`, color: theme.tagColor }];
  if (member?.model) {
    tags.push({ text: truncateUtf8(member.model, 24), color: "neutral" });
  } else if (entry?.kind === "brief") {
    tags.push({ text: "brief", color: "neutral" });
  }
  if (shortId) {
    tags.push({ text: shortId, color: "neutral" });
  }

  const bodyContent = truncateUtf8(text || "(empty board message)", 5500);
  const card = makeCard({
    header: makeHeader({
      title: `${theme.emoji} @${agent}`,
      subtitle: entry?.time ? `Board #${seq} · ${entry.time}` : `Board #${seq}`,
      template: theme.template,
      tags,
    }),
    elements: [
      {
        tag: "markdown",
        content: bodyContent,
      },
    ],
  });

  return enforceCardBudget(card, maxCardBytes);
}

/**
 * Truncate markdown text so that Feishu's **double-encoded** outer `POST /open-apis/im/v1/messages`
 * request body (`{"receive_id":"...","msg_type":"post","content":"<escaped inner JSON>"}`)
 * stays strictly below `maxEnvelopeBytes` (default 24 KB, well under Feishu's 30 KB limit).
 */
export function measureFeishuPostEnvelopeBytes(markdown) {
  const txt = String(markdown ?? "");
  const escapeGoHtml = (jsonStr) => jsonStr.replace(/[<>&\u2028\u2029]/g, "\\u003c");
  const inner = escapeGoHtml(
    JSON.stringify({ zh_cn: { content: [[{ tag: "md", text: txt }]] } })
  );
  const outer = escapeGoHtml(
    JSON.stringify({
      receive_id: "oc_00000000000000000000000000000000",
      msg_type: "post",
      content: inner,
    })
  );
  return Buffer.byteLength(outer, "utf8");
}

export function truncateForFeishuPost(
  markdown,
  maxEnvelopeBytes = 24_000,
  suffix = "\n… *(truncated)*"
) {
  const input = String(markdown ?? "");
  const measure = measureFeishuPostEnvelopeBytes;
  if (measure(input) <= maxEnvelopeBytes) return input;
  if (measure("") > maxEnvelopeBytes) return "";

  const effectiveSuffix = measure(suffix) <= maxEnvelopeBytes ? suffix : "";
  const chars = Array.from(input);
  let lo = 0;
  let hi = chars.length;
  let best = "";
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = chars.slice(0, mid).join("") + effectiveSuffix;
    if (measure(candidate) <= maxEnvelopeBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

export function buildFinalCardWithMeta({
  group=false,
  status = "done",
  conversationId = "",
  title = "",
  response = "",
  error = "",
  durationSec = 0,
  usage = null,
  boardCount = 0,
  cwd = "",
  truncatedToFollowUp = false,
  maxCardBytes = DEFAULT_MAX_CARD_BYTES,
}) {
  if(group) {
    title="Swarm session";
    cwd="";
    response=status==="waiting_input" ? "Private input required. Start a new interview by direct message to the bot." :
      "Turn ended. Review the full response locally.";
    error=error ? "Check the local session for details." : "";
    usage=null;
  }
  const style = STATUS_STYLE[status] || STATUS_STYLE.done;
  const shortId = conversationId ? conversationId.slice(0, 8) : "n/a";
  const tags = [{ text: style.label, color: style.template === "grey" ? "neutral" : style.template }];
  if (conversationId) tags.push({ text: shortId, color: "neutral" });
  if (boardCount > 0) tags.push({ text: `${boardCount} posts`, color: "blue" });

  const stats = [];
  if (cwd) stats.push(`📁 ${basename(cwd)}`);
  stats.push(`⏱ ${formatDuration(durationSec)}`);
  if (usage?.total_tokens) {
    stats.push(`🪙 ${Number(usage.total_tokens).toLocaleString("en-US")} tok`);
  }

  const trimmedInput = String(response || "").trim();
  const buildWithFlag = (showOverflowNote) => {
    const elements = [];
    if (error) {
      elements.push({
        tag: "markdown",
        content: `**Error**\n\`\`\`\n${truncateUtf8(error, 3500)}\n\`\`\``,
      });
    }
    let responseElementIdx = -1;
    if (trimmedInput) {
      const preTrimmed = truncateUtf8(trimmedInput, FINAL_CARD_RESPONSE_MAX_BYTES);
      responseElementIdx = elements.length;
      elements.push({
        tag: "markdown",
        content: preTrimmed,
      });
    } else if (!error) {
      elements.push({
        tag: "markdown",
        content:
          status === "stopped"
            ? "Turn stopped by user. Conversation remains resumable."
            : status === "timeout"
              ? "Turn hit `FEISHU_AGY_PRINT_TIMEOUT` before completing. Reply directly to continue, or set `FEISHU_AGY_PRINT_TIMEOUT=0s` for unlimited turns."
              : "Turn finished with no text response.",
      });
    }

    if (showOverflowNote) {
      elements.push({
        tag: "markdown",
        content: "*Output truncated to fit card budget — full text follows in the next message.*",
      });
    }

    elements.push({ tag: "hr" });
    elements.push({
      tag: "markdown",
      content:
        group && status==="waiting_input" ? "Keep interview answers out of the group." :
        status === "waiting_input"
          ? `Reply in plain text to continue \`${shortId}\` · \`/status\` details · \`/stop\` abort`
          : status === "timeout"
            ? `Reply directly to resume \`${shortId}\` · Set \`FEISHU_AGY_PRINT_TIMEOUT=0s\` for unlimited turns`
            : `Reply directly to continue \`${shortId}\` · \`/new\` fresh swarm · \`/resume\` switch session`,
    });

    const card = enforceCardBudget(
      makeCard({
        header: makeHeader({
          title: `${style.emoji} ${title || (status === "timeout" ? "Swarm Turn Timed Out" : "Swarm Turn Complete")}`,
          subtitle: stats.join("  ·  "),
          template: style.template,
          tags,
        }),
        elements,
      }),
      maxCardBytes
    );
    const renderedResponse =
      responseElementIdx >= 0 ? card.body.elements[responseElementIdx]?.content || "" : "";
    const wasTruncated = Boolean(trimmedInput && renderedResponse !== trimmedInput);
    return { card, responseTruncated: wasTruncated };
  };

  const firstPass = buildWithFlag(truncatedToFollowUp);
  if (firstPass.responseTruncated && !truncatedToFollowUp) {
    return buildWithFlag(true);
  }
  return firstPass;
}

export function buildFinalCard(opts) {
  return buildFinalCardWithMeta(opts).card;
}

export function buildSessionPickerCardWithMeta({
  items = [],
  activeConversationId = "",
  nonce = "",
  ttlMinutes = 10,
  nowMs = Date.now(),
  maxCardBytes = DEFAULT_MAX_CARD_BYTES,
}) {
  const buildCardForSlice = (slice, omittedCount) => {
    const elements = [];
    if (slice.length === 0) {
      elements.push({
        tag: "markdown",
        content: "No resumable sessions found yet.\nSend `/new <your task>` to launch your first Swarm!",
      });
    } else {
      const lines = slice.map((item, idx) => {
        const num = idx + 1;
        const activeMark = item.conversationId === activeConversationId ? " 👈 **active**" : "";
        const swarmBadge = item.isSwarm
          ? `🐝 Swarm (${item.workerCount || 0}w)`
          : "💬 Session";
        const busyBadge = item.busy ? " · 🔵 busy" : "";
        const age = formatRelativeAge(item.updatedAt, nowMs);
        const safeTitle = truncateUtf8(String(item.title || "(untitled)").replace(/\s+/g, " "), 90);
        const shortCode = item.shortId || String(item.conversationId || "unknown").slice(0, 8);
        return `**${num}.** \`${shortCode}\` ${swarmBadge}${busyBadge}${activeMark}\n   ${safeTitle} *(${age})*`;
      });
      if (omittedCount > 0) {
        lines.push(`*+${omittedCount} older session(s) omitted to fit card size — use \`/resume <id-prefix>\`.*`);
      }
      elements.push({
        tag: "markdown",
        content: lines.join("\n\n"),
      });
      elements.push({ tag: "hr" });
      elements.push({
        tag: "markdown",
        content: `Reply \`/resume <number>\` (valid ${ttlMinutes}m) or \`/resume <id-prefix>\` (≥6 chars).`,
      });
    }

    const tags = [{ text: `${slice.length} sessions`, color: "blue" }];
    if (nonce) tags.push({ text: `#${nonce}`, color: "neutral" });

    return makeCard({
      header: makeHeader({
        title: "🗂️ Select a Session to Resume",
        subtitle: "Sorted by most recently updated",
        template: "indigo",
        tags,
      }),
      elements,
    });
  };

  // Fit as many full rows as cleanly fit within `maxCardBytes` so displayed rows == selectable rows!
  let shownCount = items.length;
  let card = buildCardForSlice(items, 0);
  while (shownCount > 1 && measurePatchEnvelopeBytes(card) > maxCardBytes) {
    shownCount -= 1;
    card = buildCardForSlice(items.slice(0, shownCount), items.length - shownCount);
  }
  const displayedItems = items.slice(0, shownCount);
  return {
    card: enforceCardBudget(card, maxCardBytes),
    displayedItems,
  };
}

export function buildSessionPickerCard(opts) {
  return buildSessionPickerCardWithMeta(opts).card;
}

export function buildBoardSummaryCard({
  conversationId = "",
  title = "",
  entries = [],
  maxCardBytes = DEFAULT_MAX_CARD_BYTES,
}) {
  const shortId = conversationId ? conversationId.slice(0, 8) : "n/a";
  const elements = [];

  if (entries.length === 0) {
    elements.push({
      tag: "markdown",
      content: "No Swarm board posts found for this session yet.",
    });
  } else {
    const lines = entries.map((entry) => {
      const theme = getAgentTheme(entry.agent, entry.text);
      const snippet = truncateUtf8(String(entry.text || "").replace(/\s+/g, " ").trim(), 240);
      return `${theme.emoji} **#${entry.seq} @${entry.agent}** *(${entry.time || ""})*\n${snippet}`;
    });
    elements.push({
      tag: "markdown",
      content: lines.join("\n\n"),
    });
  }

  const card = makeCard({
    header: makeHeader({
      title: `📋 Swarm Board · ${title || shortId}`,
      subtitle: `Showing latest ${entries.length} post(s)`,
      template: "blue",
      tags: [{ text: shortId, color: "neutral" }],
    }),
    elements,
  });

  return enforceCardBudget(card, maxCardBytes);
}

export function buildNoticeCard({
  title,
  subtitle = "",
  template = "blue",
  body = "",
  hint = "",
  tags = [],
  maxCardBytes = DEFAULT_MAX_CARD_BYTES,
}) {
  const elements = [];
  if (body) {
    elements.push({ tag: "markdown", content: body });
  }
  if (hint) {
    elements.push({ tag: "hr" });
    elements.push({ tag: "markdown", content: hint });
  }
  const card = makeCard({
    header: makeHeader({ title, subtitle, template, tags }),
    elements,
  });
  return enforceCardBudget(card, maxCardBytes);
}

export function buildHelpCard({ allowWorkspaces = false, maxCardBytes = DEFAULT_MAX_CARD_BYTES } = {}) {
  const lines = [
    "**Session Commands** *(supports full-width `／` & Chinese aliases)*",
    "- `/new [task]` (`/新任务`) — Start a fresh `/all-in-1-swarm` session (bare `/new` arms next message for 10m)",
    "- `/resume [N | id-prefix]` (`/继续`) — Pick or switch to an existing session",
    "- `/sessions` (`/会话`) — List recent resumable sessions",
    "- `/status` (`/状态`) — Show active session, queue, and Swarm roster",
    "- `/board [N]` (`/看板`) — Show latest N Swarm board messages",
    "- `/stop` (`/停止`) — Abort running turn & clear queue (session stays resumable)",
    "- `/cancel` (`/取消`) — Drop queued follow-up without stopping current turn",
    "- `/model [model] [effort]` (`/模型`) — Show or switch coordinator model & effort (`/model reset` restores default)",
  ];
  if (allowWorkspaces) {
    lines.push("- `/cwd [path]` (`/目录`) — Show or switch workspace (within allowed roots)");
    lines.push("- `/new --cwd <path> [task]` — Start a fresh session in a specific workspace");
  }
  lines.push("- `/help` (`/帮助`) — Show this guide");
  lines.push(
    "",
    "**Scored Swarm Commands** *(auto-tracks active run per chat; `--run ID` optional)*",
    "- `/all-in-1-swarm:evolve <goal>` *(or `/all-in-1-swarm-evolve <goal>`)* — Explore improvements (batched interview → live round scores → best pick)",
    "- `/all-in-1-swarm:optimize <goal>` *(or `/all-in-1-swarm-optimize <goal>`)* — Refine a working baseline with focused diffs",
    "- `/all-in-1-swarm:evolve status [--run ID]` — Instant score progression & status card",
    "- `/all-in-1-swarm:evolve resume [--run ID] [clarification]` — Refresh readiness or resolve deadlock",
    "- `/all-in-1-swarm:evolve stop [--run ID]` — Durably pause a run (send `/stop` first if a turn is active)",
    "- `/all-in-1-swarm:evolve apply [--run ID]` — Review best pick digest & confirm apply (never auto-applies)",
    "*(Rolecasts work across Swarm, Evolve & Optimize: `/all-in-1-swarm:allocate-rolecast`, `/all-in-1-swarm:list-rolecast`, `/all-in-1-swarm:edit-rolecast`, `/all-in-1-swarm:<N>`, `/all-in-1-swarm:evolve:<N> <goal>`, `/all-in-1-swarm:optimize:<N> <goal>`, and legacy `/all-in-1-swarm-evolve` / `/all-in-1-swarm-optimize`. Reply in plain text during interviews.)*"
  );

  return buildNoticeCard({
    title: "🐝 all-in-1-swarm Feishu Mobile Bridge",
    subtitle: "Submit, iterate, and monitor multi-model swarms from Feishu",
    template: "indigo",
    body: lines.join("\n"),
    hint: "Once a session is active, send plain text directly to iterate and optimize requirements.",
    maxCardBytes,
  });
}

// =============================================================================
// Evolve / Optimize Card 2.0 Builders (<= 24 KB double-encoded, <= 3 tags)
// =============================================================================

function scoreOf(snap,item) {
  return snap.metric && snap.metric===snap.endpoint ? item?.endpointScore ?? item?.scalar : item?.scalar;
}
const difference=(a,b)=>Number.isFinite(a) && Number.isFinite(b) ? a-b : null;
function scaled(q,coord,delta=false) {
  if(!Number.isFinite(q)) return "unavailable";
  const low=Number(coord?.low), high=Number(coord?.high);
  if(!Number.isFinite(low+high) || high<=low) return delta?formatEvolveDelta(q):formatEvolveScore(q);
  const min=coord.direction==="min";
  const value=(delta?0:min?high:low)+(min?-1:1)*q*(high-low)/1e6;
  return (delta && value>=0 ? "+" : "")+value.toFixed(low===0 && high===1 ? 3 : 2);
}
export function formatEvolveScore(qValue) {
  const n = Number(qValue);
  if (!Number.isFinite(n)) return "0.000";
  return (n / 1_000_000).toFixed(3);
}

const ABS_PATH_RE = /(?:~\/|\/(?:Users|home|var|tmp|opt|etc|private)\/)[^\s，。、；：,;!?"'()（）【】[\]<>]+/g;
const WIN_PATH_RE = /[A-Za-z]:\\[^\s，。、；：,;!?"'()（）【】[\]<>]+/g;
const URL_RE = /https?:\/\/[^\s，。、；：,;!?"'()（）【】[\]<>]+/g;
const BOILERPLATE_PATH_NAME_RE =
  /^(?:evolve_config_template\.json|config\.json|init_payload[^/]*\.json|eval_adapter\.py|run_eval\.sh|SKILL\.md|README(?:\.zh-CN)?\.md|package\.json)$/i;

function extractProjectHint(paths) {
  for (let i = paths.length - 1; i >= 0; i -= 1) {
    const segs = paths[i].replace(/\\/g, "/").split("/").filter(Boolean);
    const last = segs[segs.length - 1] || "";
    if (!last) continue;
    if (!BOILERPLATE_PATH_NAME_RE.test(last) && !/\.[a-z0-9]{1,5}$/i.test(last)) {
      return last;
    }
    const parent = segs[segs.length - 2] || "";
    if (parent && !/^(?:assets|config|scripts|lib|src|bin|evolve|private|Projects|Research)$/i.test(parent)) {
      return parent;
    }
  }
  return "";
}

/**
 * Distills a long/path-heavy prompt into a crisp single-line Feishu card title
 * instead of slicing raw filesystem paths.
 */
export function summarizeDisplayTitle(rawText, { prefix = "", fallback = "", maxChars = 48 } = {}) {
  const original = String(rawText ?? "").trim();
  const safePrefix = String(prefix ?? "").trim();
  if (!original) {
    const fb = String(fallback || "").trim();
    return safePrefix ? (fb ? `${safePrefix}: ${fb}` : safePrefix) : fb || "all-in-1-swarm";
  }

  // Strip leading slash commands and extract/remove raw paths & URLs BEFORE stripping markdown symbols
  const foundPaths = [];
  const collectPath = (m) => {
    foundPaths.push(m);
    return " ";
  };
  let text = original
    .replace(/^\/all-in-1-swarm(?:-(?:evolve|optimize))?\b\s*/i, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(ABS_PATH_RE, collectPath)
    .replace(WIN_PATH_RE, collectPath)
    .replace(URL_RE, " ")
    .replace(/[`*#>]+/g, " ");

  // Take the first meaningful non-header paragraph/line before detailed numbered sections (【1. ...】 / 1. ...)
  const firstParagraph =
    text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !/^【/.test(l)) || text;

  // Clean up orphaned prepositions/connectors left behind after removing file paths
  let cleaned = firstParagraph
    .replace(/\s+/g, " ")
    .replace(
      /(?:基于|使用|根据|按照|针对|在)\s*(?:(?:和|与|及|、)\s*(?:隔离基线|基线目录|基线仓库|隔离仓库|模板|配置|文件|目录|项目|仓库)?\s*)*/g,
      " "
    )
    .replace(/^(?:基于|使用|根据|按照|针对|在|对|把|将|请|帮我|我想|我需要|需要|和|与|及|隔离基线|基线目录|模板|配置|文件)\s*/g, "")
    .replace(/\b(?:in|at|from|of|on|using|under)\s+(?=(?:without|with|to|for|and|by|on|in|,|\.|;|$))/gi, "")
    .replace(/^(?:and|with|using|from|in|on|for|based on|please)\s+/i, "")
    .replace(/\s+/g, " ")
    .replace(/^[，。、；：,:;\-·\s]+/, "")
    .trim();

  // Trim trailing procedural clauses ("，按以下...", "，无需反复追问...", "，直接通过...")
  cleaned = cleaned
    .replace(/[，,;；]\s*(?:按以下|按照以下|无需|不用|直接通过|不要反复|并按|并在|同时把|然后).*$/, "")
    .replace(/[：:]\s*$/, "")
    .trim();

  // If the prefix already says "Evolve" / "Optimize", avoid redundant leading "Evolve " / "Optimize "
  if (safePrefix) {
    const escaped = safePrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    cleaned = cleaned.replace(new RegExp(`^${escaped}[:：\\s-]+`, "i"), "").trim();
  }

  const projectHint = extractProjectHint(foundPaths);
  if (!cleaned) {
    cleaned = projectHint || String(fallback || "").trim() || original.replace(/\s+/g, " ");
  } else if (
    projectHint &&
    !cleaned.toLowerCase().includes(projectHint.toLowerCase()) &&
    cleaned.length + projectHint.length + 3 <= maxChars
  ) {
    cleaned = `${projectHint} · ${cleaned}`;
  }

  // Soft-truncate at natural clause/word boundary to fit cleanly in mobile card headers
  const chars = [...cleaned];
  if (chars.length > maxChars) {
    let cut = chars.slice(0, maxChars - 1).join("");
    const lastSpace = cut.lastIndexOf(" ");
    if (lastSpace >= Math.floor(maxChars * 0.6) && /[A-Za-z0-9]/.test(cut[cut.length - 1])) {
      cut = cut.slice(0, lastSpace);
    }
    cleaned = `${cut.replace(/[，。、；：,:;\-·\s]+$/, "")}…`;
  }

  return safePrefix ? `${safePrefix}: ${cleaned}` : cleaned;
}

export function formatEvolveDelta(qDelta) {
  const n = Number(qDelta);
  if (!Number.isFinite(n) || n === 0) return "±0.000";
  const sign = n > 0 ? "+" : "-";
  return `${sign}${(Math.abs(n) / 1_000_000).toFixed(3)}`;
}

function evolveCmdPrefix(mode) {
  return mode === "optimize" ? "/all-in-1-swarm-optimize" : "/all-in-1-swarm-evolve";
}

function formatBudgetLine(usage = {}, limits = {}, budgetPct = 0) {
  const parts = [];
  if (limits.money || usage.money) parts.push("Money "+(usage.money ?? "unavailable")+"/"+(limits.money ?? "unavailable")+" "+(limits.currency ?? ""));
  if (limits.evalCalls > 0) parts.push(`Evals ${usage.evalCalls ?? "unavailable"}/${limits.evalCalls}`);
  if (limits.dispatches > 0) parts.push(`Dispatches ${usage.dispatches ?? "unavailable"}/${limits.dispatches}`);
  if (limits.activeMs > 0) {
    parts.push(`Time ${usage.activeMs==null ? "unavailable" : formatDuration(usage.activeMs / 1000)}/${formatDuration(limits.activeMs / 1000)}`);
  }
  if (budgetPct > 0) parts.push(`${budgetPct}%`);
  return parts.join(" · ") || "Budget active";
}

function buildCompactTrajectory(baselineScalar, rounds = [], maxPoints = 6, coord) {
  const pts = [`R0 ${scaled(baselineScalar,coord)}`];
  const slice = rounds.length > maxPoints ? rounds.slice(-maxPoints) : rounds;
  if (rounds.length > maxPoints) {
    pts.push("…");
  }
  for (const r of slice) {
    pts.push(`R${r.number} ${scaled(r.best,coord)}`);
  }
  return pts.join(" → ");
}

export function buildEvolveStartCard(snap, { maxCardBytes = DEFAULT_MAX_CARD_BYTES } = {}) {
  const cmd = evolveCmdPrefix(snap.mode);
  const modeUpper = snap.mode === "optimize" ? "OPTIMIZE" : "EVOLVE";
  const tags = [
    { text: modeUpper, color: "indigo" },
    { text: "BASELINE", color: "wathet" },
    { text: truncateUtf8(snap.runId, 20), color: "neutral" },
  ];

  const baseScore = scaled(scoreOf(snap,snap.baseline) ?? 0,snap.scoreCoord);
  const showEndpoint = snap.endpoint && snap.endpoint !== (snap.metric ?? snap.combinedId);
  const endpointLine = showEndpoint
    ? ` · Endpoint (\`${snap.endpoint}\`): **${scaled(snap.baseline?.endpointScore ?? 0,snap.endpointCoord)}**`
    : "";
  const baseObjLine = Array.isArray(snap.baseline?.objectives) && snap.baseline.objectives.length > 1
    ? `\n**Objectives:** ${snap.baseline.objectives.map((o) => `${o.id}=\`${o.display}\``).join(" · ")}`
    : "";

  const elements = [
    {
      tag: "markdown",
      content: `**Goal:** ${truncateUtf8(snap.goal || "(no goal)", 320)}`,
    },
    {
      tag: "markdown",
      content:
        (snap.best?.scalar===null ? "Best unavailable\n" : "")+
        `**Baseline Frozen (C0):** **${baseScore}**${endpointLine}${baseObjLine}\n` +
        `**Fidelity:** \`${snap.tier || "deterministic"}\` · **Limits:** ${snap.maxRounds || 0} rounds / ${snap.maxAttempts || 0} attempts\n` +
        `**Budget:** ${formatBudgetLine(snap.usage, snap.limits, snap.budgetPct)}`,
    },
    { tag: "hr" },
    {
      tag: "markdown",
      content: `\`${cmd} status --run ${snap.runId}\` · \`/stop\` abort turn`,
    },
  ];

  const card = makeCard({
    header: makeHeader({
      title: `🧬 ${modeUpper === "OPTIMIZE" ? "Optimize" : "Evolve"} Baseline Frozen`,
      subtitle: (snap.inspectOnly ? "Inspect-only · " : "")+`📁 ${snap.repoLabel || "repo"} · Run ${truncateUtf8(snap.runId, 24)}`,
      template: "wathet",
      tags,
    }),
    elements,
  });
  return enforceCardBudget(card, maxCardBytes);
}

export function buildEvolveRoundCard(
  snap,
  { missedCount = 1, maxCardBytes = DEFAULT_MAX_CARD_BYTES } = {}
) {
  const effectiveMax = Math.min(Number(maxCardBytes) || DEFAULT_MAX_CARD_BYTES, DEFAULT_MAX_CARD_BYTES);
  const cmd = evolveCmdPrefix(snap.mode);
  const modeUpper = snap.mode === "optimize" ? "OPTIMIZE" : "EVOLVE";
  const latest = snap.rounds?.[snap.rounds.length - 1] || null;
  const roundNum = latest?.number || snap.completedRounds || 0;
  const maxRounds = snap.maxRounds || 0;

  const baseScore = scoreOf(snap,snap.baseline);
  const prevBest = latest && "prevBest" in latest ? latest.prevBest :
    snap.baseline?.eligible===false ? null : baseScore;
  const curBest = latest && "best" in latest ? latest.best : scoreOf(snap,snap.best);
  const deltaPrev = difference(curBest,prevBest);
  const deltaBase = difference(curBest,baseScore);

  const improved = Boolean(latest?.material) || deltaPrev > 0;
  const hasSplitOrVeto = Boolean(latest?.split) || (latest?.vetoedCount || 0) > 0;
  const template = improved ? "green" : hasSplitOrVeto ? "orange" : "blue";
  const change=deltaPrev==null ? null : snap.scoreCoord?.direction==="min" ? -deltaPrev : deltaPrev;
  const arrow = change==null ? "" : change>0 ? "▲" : change<0 ? "▼" : "→";

  const tags = [
    { text: `R${roundNum}/${maxRounds || "?"}`, color: template },
    { text: deltaBase === 0 ? "FLAT" : scaled(deltaBase,snap.scoreCoord,true), color: deltaBase > 0 ? "green" : "neutral" },
    { text: modeUpper, color: "indigo" },
  ];

  const showEndpoint = snap.endpoint && snap.endpoint !== (snap.metric ?? snap.combinedId);

  const buildWithDetail = ({ includeHistory, includeTickets, maxHypBytes, maxTrajectoryPts }) => {
    const elements = [];

    const frontTagStr = Array.isArray(snap.frontierTags) && snap.frontierTags.length
      ? ` [${snap.frontierTags.slice(0, 6).join(", ")}]`
      : "";
    const kpiLines = [
      `**${snap.metric || "Score"}:** ${scaled(baseScore,snap.scoreCoord)} → ${scaled(prevBest,snap.scoreCoord)} → **${scaled(curBest,snap.scoreCoord)}** (${arrow} ${scaled(deltaPrev,snap.scoreCoord,true)} round · ${scaled(deltaBase,snap.scoreCoord,true)} vs base)`,
    ];
    if (showEndpoint) {
      kpiLines.push(
        `**Endpoint (\`${snap.endpoint}\`):** ${scaled(snap.baseline?.endpointScore ?? 0,snap.endpointCoord)} → **${scaled(snap.best?.endpointScore,snap.endpointCoord)}** (${scaled(difference(snap.best?.endpointScore,snap.baseline?.endpointScore),snap.endpointCoord,true)})`
      );
    }
    if (Array.isArray(snap.best?.objectives) && snap.best.objectives.length > 1) {
      kpiLines.push(
        `**Best Objectives (${snap.best?.tag || "C0"}):** ${snap.best.objectives.map((o) => `${o.id}=\`${o.display}\``).join(" · ")}`
      );
    }
    kpiLines.push(
      `**Round Outcome:** ✅ ${latest?.admittedCount || 0} admitted · ❌ ${latest?.rejectedCount || 0} rejected` +
        ((latest?.vetoedCount || 0) > 0 ? ` (🛡️ ${latest.vetoedCount} vetoed)` : "") +
        ` · Frontier: ${snap.frontierCount || 0}${frontTagStr} · HV: ${formatEvolveScore(latest?.hv ?? snap.best?.hv ?? 0)}`
    );
    if (missedCount > 1) {
      kpiLines.push(`*Coalesced ${missedCount} rounds since last update.*`);
    }
    elements.push({ tag: "markdown", content: kpiLines.join("\n") });

    if (includeTickets && Array.isArray(latest?.ticketDetails) && latest.ticketDetails.length > 0) {
      const stepLines = latest.ticketDetails.slice(0, 6).map((td) => {
        const icon = td.status === "ADMITTED" ? "✅" : td.reason === "HARD_VETO" ? "🛡️" : td.status === "REJECTED" ? "❌" : "⚠️";
        const who = td.proposer ? `${truncateUtf8(td.proposer, 22)}/${td.intent || "evolve"}` : (td.intent || "evolve");
        const scorePart = td.scalar !== null && td.scalar !== undefined
          ? `**${scaled(td.scalar,snap.scoreCoord)}** (${scaled(td.deltaParent ?? 0,snap.scoreCoord,true)} vs ${td.parentTag})`
          : `\`${td.reason || td.status}\``;
        const objPart = td.objectives?.length > 1
          ? ` · ${td.objectives.filter((o) => o.id !== snap.combinedId).slice(0, 3).map((o) => `${o.id}=${o.display}`).join(", ")}`
          : "";
        const reasonTail = td.status !== "ADMITTED" && td.scalar !== null && td.reason ? ` · \`${td.reason}\`` : "";
        const resTag = td.researchCount > 0 ? ` · 🔍${td.researchCount}` : "";
        return `- ${icon} **#${td.ordinal + 1}** \`${td.parentTag}→${td.candidateTag}\` · ${scorePart} · ${who}${objPart}${reasonTail}${resTag}`;
      });
      elements.push({
        tag: "markdown",
        content: `**Step Scores (GEPA):**\n${stepLines.join("\n")}`,
      });
    }

    // Qualitative textual performance summary
    const perfLines = [];
    if (latest?.topAdmitted) {
      const top = latest.topAdmitted;
      const hyp = top.hypothesis
        ? truncateUtf8(top.hypothesis.replace(/\s+/g, " "), maxHypBytes)
        : "Admitted candidate passed replay and unanimous review.";
      const unitInfo = top.units?.length ? ` (${top.units.slice(0, 3).join(", ")})` : "";
      const tagLabel = top.tag ? `${top.tag} ` : "";
      perfLines.push(
        `**Top Admitted** · ${tagLabel}\`${top.artifact.slice(0, 10)}\` · **${scaled(top.scalar,snap.scoreCoord)}**${unitInfo}\n*${hyp}*`
      );
    } else if (latest?.vetoReasons?.length) {
      perfLines.push(
        `**Veto Findings:** ${truncateUtf8(latest.vetoReasons.join("; "), maxHypBytes)}`
      );
    } else {
      perfLines.push("*No new candidate admitted this round; search continues from current archive.*");
    }
    elements.push({ tag: "markdown", content: perfLines.join("\n") });

    if (includeHistory && snap.rounds?.length > 0) {
      elements.push({
        tag: "markdown",
        content: `**Trajectory:** ${buildCompactTrajectory(baseScore, snap.rounds, maxTrajectoryPts,snap.scoreCoord)}`,
      });
    }

    elements.push({ tag: "hr" });
    elements.push({
      tag: "markdown",
      content:
        `**Budget:** ${formatBudgetLine(snap.usage, snap.limits, snap.budgetPct)} · Attempts ${snap.attempts || 0}/${snap.maxAttempts || 0}\n` +
        `\`${cmd} status --run ${snap.runId}\` · \`${cmd} stop --run ${snap.runId}\``,
    });

    return makeCard({
      header: makeHeader({
        title: `📈 Round ${roundNum}/${maxRounds || "?"} · ${scaled(curBest,snap.scoreCoord)} (${scaled(deltaBase,snap.scoreCoord,true)})`,
        subtitle: (snap.inspectOnly ? "Inspect-only · " : "")+`📁 ${snap.repoLabel || "repo"} · Run ${truncateUtf8(snap.runId, 24)} · ${snap.phase}`,
        template,
        tags,
      }),
      elements,
    });
  };

  const tiers = [
    { includeHistory: true, includeTickets: true, maxHypBytes: 360, maxTrajectoryPts: 6 },
    { includeHistory: true, includeTickets: true, maxHypBytes: 180, maxTrajectoryPts: 4 },
    { includeHistory: true, includeTickets: false, maxHypBytes: 180, maxTrajectoryPts: 4 },
    { includeHistory: false, includeTickets: false, maxHypBytes: 120, maxTrajectoryPts: 0 },
  ];
  for (const t of tiers) {
    const card = buildWithDetail(t);
    if (measurePatchEnvelopeBytes(card) <= effectiveMax) return card;
  }
  return enforceCardBudget(buildWithDetail(tiers[tiers.length - 1]), effectiveMax);
}

export function buildEvolveAlertCard(
  snap,
  { alertType = "PAUSED_DEADLOCK", maxCardBytes = DEFAULT_MAX_CARD_BYTES } = {}
) {
  const cmd = evolveCmdPrefix(snap.mode);
  const modeUpper = snap.mode === "optimize" ? "OPTIMIZE" : "EVOLVE";
  const tags = [
    { text: "ACTION NEEDED", color: "orange" },
    { text: modeUpper, color: "indigo" },
    { text: truncateUtf8(snap.runId, 20), color: "neutral" },
  ];

  let title = "⚠️ Evolution Action Needed";
  let body = "";
  let hint = "";

  if (alertType === "PAUSED_DEADLOCK") {
    title = "⚠️ Verifier Deadlock — Clarification Needed";
    const rules = snap.disputedRules?.length
      ? snap.disputedRules.map((r) => `- \`${r}\``).join("\n")
      : "- *(check status for disputed rules)*";
    body =
      `Run \`${snap.runId}\` paused after **${snap.splitStreak || 2}** consecutive split rounds.\n\n` +
      `**Disputed Rules:**\n${rules}\n\n` +
      `**How to resume:** Reply with your clarification using:\n` +
      `\`${cmd} resume --run ${snap.runId} <your clarification>\``;
    hint = `Or pause permanently with \`${cmd} stop --run ${snap.runId}\`.`;
  } else if (alertType === "WAITING_VERIFIER") {
    title = "⚠️ Waiting for Verifier Panel";
    const label=Number.isInteger(snap.activeTicket?.ordinal) ? " · C"+(snap.activeTicket.ordinal+1) : "";
    const missing =
      snap.missingEvidence === "verifier-panel"
        ? "No eligible verifier panel is currently available."
        : `Pending verifier seat \`#${snap.missingEvidence ?? 0}\` or replay evidence.`;
    body =
      `Run \`${snap.runId}\` is waiting on verification${label}.\n${missing}\n\n` +
      `Refresh provider readiness and continue with:\n` +
      `\`${cmd} resume --run ${snap.runId}\``;
    hint = `Check details with \`${cmd} status --run ${snap.runId}\`.`;
  } else {
    title = `⚠️ Budget Notice (${snap.budgetPct || 80}% Used)`;
    body =
      `Run \`${snap.runId}\` has consumed **${snap.budgetPct || 80}%** of its configured budget.\n` +
      `${formatBudgetLine(snap.usage, snap.limits, snap.budgetPct)}\n` +
      `Current Best: **${scaled(scoreOf(snap,snap.best),snap.scoreCoord)}** (${scaled(difference(scoreOf(snap,snap.best),scoreOf(snap,snap.baseline)),snap.scoreCoord,true)} vs baseline).`;
    hint = `Let it finalize naturally or pause with \`${cmd} stop --run ${snap.runId}\`.`;
  }

  return buildNoticeCard({
    title,
    subtitle: (snap.inspectOnly ? "Inspect-only · " : "")+`📁 ${snap.repoLabel || "repo"} · Round ${snap.completedRounds || 0}/${snap.maxRounds || "?"}`,
    template: "orange",
    body,
    hint,
    tags,
    maxCardBytes,
  });
}

const OUTCOME_STYLE = {
  RELEASE_READY: { template: "green", emoji: "🏆", label: "RELEASE READY" },
  APPLIED: { template: "green", emoji: "✅", label: "APPLIED" },
  NO_RELEASE: { template: "orange", emoji: "⚠️", label: "NO RELEASE" },
  NO_FINALIST: { template: "orange", emoji: "⚠️", label: "NO FINALIST" },
  STOPPED: { template: "grey", emoji: "🛑", label: "STOPPED" },
};

/**
 * Build Final Summary & Best Pick card with semantic tier-shrinking so
 * `runId`, score delta, full 64-char `content_sha256`, file count, and
 * standalone `apply` command are never truncated or dropped.
 */
export function buildEvolveSummaryCardWithMeta(
  snap,
  { maxCardBytes = DEFAULT_MAX_CARD_BYTES } = {}
) {
  const effectiveMax = Math.min(Number(maxCardBytes) || DEFAULT_MAX_CARD_BYTES, DEFAULT_MAX_CARD_BYTES);
  const style = OUTCOME_STYLE[snap.phase] || OUTCOME_STYLE.STOPPED;
  const cmd = evolveCmdPrefix(snap.mode);
  const modeUpper = snap.mode === "optimize" ? "OPTIMIZE" : "EVOLVE";
  const finalist = snap.finalist || null;
  const allFiles = Array.isArray(finalist?.files) ? finalist.files.map((f) => f.path) : [];

  const tags = [
    { text: style.label, color: style.template === "grey" ? "neutral" : style.template },
    { text: modeUpper, color: "indigo" },
    { text: truncateUtf8(snap.runId, 20), color: "neutral" },
  ];

  const baseScore = scoreOf(snap,snap.baseline) ?? 0;
  const finalScore = finalist ? scoreOf(snap,finalist) : scoreOf(snap,snap.best);
  const deltaScore = difference(finalScore,baseScore);
  const showEndpoint = snap.endpoint && snap.endpoint !== (snap.metric ?? snap.combinedId);

  const buildTier = ({ maxPaths, includeRounds, includeLessons, maxHypBytes, maxGoalBytes }) => {
    const elements = [];

    // 1. Core KPI & outcome summary (protected)
    const kpiLines = [];
    if (maxGoalBytes > 0 && snap.goal) {
      kpiLines.push(`**Goal:** ${truncateUtf8(snap.goal, maxGoalBytes)}`);
    }
    kpiLines.push(
      `**${snap.metric || "Score"}:** ${scaled(baseScore,snap.scoreCoord)} → **${scaled(finalScore,snap.scoreCoord)}** (${scaled(deltaScore,snap.scoreCoord,true)})` +
        ` · Rounds: ${snap.completedRounds || 0}/${snap.maxRounds || "?"} · Admitted: ${snap.totalAdmitted || 0}`
    );
    if (showEndpoint) {
      const epBase = snap.baseline?.endpointScore ?? 0;
      const epFinal = finalist ? finalist.endpointScore : snap.best?.endpointScore;
      kpiLines.push(
        `**Endpoint (\`${snap.endpoint}\`):** ${scaled(epBase,snap.endpointCoord)} → **${scaled(epFinal,snap.endpointCoord)}** (${scaled(difference(epFinal,epBase),snap.endpointCoord,true)})`
      );
    }
    if (snap.reason) {
      kpiLines.push(`**Stop Reason:** \`${snap.reason}\``);
    }
    elements.push({ tag: "markdown", content: kpiLines.join("\n") });

    // 2. Best Pick & Explicit Apply Confirmation (placed BEFORE verbose sections so never dropped!)
    let pathsTruncated = false;
    if (finalist) {
      const pickLines = ["**Best Pick**"];
      if (finalist.contentSha256) {
        // NEVER truncate the 64-char content_sha256!
        pickLines.push(`Bundle \`content_sha256\`: \`${finalist.contentSha256}\``);
      } else if (finalist.bundle) {
        pickLines.push(`Bundle: \`${finalist.bundle}\` *(manifest unverified)*`);
      }
      if (finalist.hypothesis && maxHypBytes > 0) {
        pickLines.push(
          `**What Improved:** *${truncateUtf8(finalist.hypothesis.replace(/\s+/g, " "), maxHypBytes)}*`
        );
      }
      if (allFiles.length > 0) {
        const shown = allFiles.slice(0, maxPaths);
        pathsTruncated = shown.length < allFiles.length;
        const pathList = shown.map((p) => `- \`${p}\``).join("\n");
        const overflowNote = pathsTruncated
          ? shown.length === 0
            ? `\n*Full list of ${allFiles.length} file(s) follows in the next message.*`
            : `\n*+${allFiles.length - shown.length} more file(s) (see follow-up message)*`
          : "";
        pickLines.push(
          `**Changed Files (${allFiles.length}, ${finalist.changedBytes || 0} B):**` +
            (pathList ? `\n${pathList}` : "") +
            overflowNote
        );
      }
      elements.push({ tag: "markdown", content: pickLines.join("\n") });
    }

    if (snap.phase === "RELEASE_READY") {
      if (snap.pathsHidden && finalist?.manifestVerified && finalist?.contentSha256) {
        elements.push({tag:"markdown",content:"Paths are hidden in group updates. Use "+cmd+" apply --run "+snap.runId+
          " to share the changed paths for review before confirming."});
      } else if (finalist?.manifestVerified && finalist?.contentSha256) {
        elements.push({
          tag: "markdown",
          content:
            `⚠️ **Changes are isolated and NOT auto-applied.** Review the digest and files above, then confirm apply by sending:\n` +
            `${cmd} apply --run ${snap.runId}`,
        });
      } else {
        elements.push({
          tag: "markdown",
          content:
            `⚠️ **Finalist bundle manifest failed verification** — cannot offer safe apply until integrity is resolved.`,
        });
      }
    } else if (snap.phase === "APPLIED") {
      elements.push({
        tag: "markdown",
        content: `✅ **Applied to repository.** Artifact \`${(snap.applied?.artifact || finalist?.artifact || "").slice(0, 12)}\` is now live.`,
      });
    } else if (snap.phase === "STOPPED") {
      elements.push({
        tag: "markdown",
        content: `Paused durably. Continue anytime with:\n${cmd} resume --run ${snap.runId}`,
      });
    }

    // 3. Optional Round Trajectory (shrunk first under tight budgets)
    if (includeRounds && snap.rounds?.length > 0) {
      const traj = buildCompactTrajectory(baseScore, snap.rounds, 8,snap.scoreCoord);
      const recentRows = snap.rounds.slice(-4).map((r) => {
        const statusIcon = r.admittedCount > 0 ? "✅" : r.vetoedCount > 0 ? "🛡️" : "⚪";
        return `**R${r.number}** · ${scaled(r.prevBest,snap.scoreCoord)} → **${scaled(r.best,snap.scoreCoord)}** (${scaled(r.deltaFromPrev,snap.scoreCoord,true)}) · ${statusIcon} ${r.admittedCount} adm`;
      });
      elements.push({ tag: "hr" });
      elements.push({
        tag: "markdown",
        content: `**Score Progression**\n${traj}\n${recentRows.join("\n")}`,
      });
    }

    // 4. Optional Lessons & Budget
    if (includeLessons && snap.topLessons?.length > 0) {
      const lessonLines = snap.topLessons
        .slice(0, 3)
        .map((l) => `- [${l.kind}] ${truncateUtf8(l.action, 140)}`);
      elements.push({
        tag: "markdown",
        content: `**Key Takeaways**\n${lessonLines.join("\n")}`,
      });
    }

    elements.push({
      tag: "markdown",
      content: `**Budget Used:** ${formatBudgetLine(snap.usage, snap.limits, snap.budgetPct)}`,
    });

    const card = makeCard({
      header: makeHeader({
        title: `${style.emoji} ${modeUpper === "OPTIMIZE" ? "Optimize" : "Evolve"} ${style.label}`,
        subtitle: (snap.inspectOnly ? "Inspect-only · " : "")+`📁 ${snap.repoLabel || "repo"} · Run ${truncateUtf8(snap.runId, 24)}`,
        template: style.template,
        tags,
      }),
      elements,
    });
    return { card, pathsTruncated };
  };

  const tiers = [
    { maxPaths: 12, includeRounds: true, includeLessons: true, maxHypBytes: 360, maxGoalBytes: 240 },
    { maxPaths: 8, includeRounds: true, includeLessons: false, maxHypBytes: 220, maxGoalBytes: 140 },
    { maxPaths: 5, includeRounds: false, includeLessons: false, maxHypBytes: 140, maxGoalBytes: 80 },
    { maxPaths: 2, includeRounds: false, includeLessons: false, maxHypBytes: 80, maxGoalBytes: 0 },
    { maxPaths: 0, includeRounds: false, includeLessons: false, maxHypBytes: 0, maxGoalBytes: 0 },
  ];

  for (const t of tiers) {
    const built = buildTier(t);
    if (measurePatchEnvelopeBytes(built.card) <= effectiveMax) {
      return { card: built.card, pathsTruncated: built.pathsTruncated, allFiles };
    }
  }
  const fallback = buildTier(tiers[tiers.length - 1]);
  return {
    card: enforceCardBudget(fallback.card, effectiveMax),
    pathsTruncated: allFiles.length > 0,
    allFiles,
  };
}

export function buildEvolveSummaryCard(snap, opts) {
  return buildEvolveSummaryCardWithMeta(snap, opts).card;
}

export function buildEvolveRunPickerCard(
  runs = [],
  { mode = "evolve", action = "status", tail, maxCardBytes = DEFAULT_MAX_CARD_BYTES } = {}
) {
  const cmd = evolveCmdPrefix(mode);
  const shown = runs.slice(0, 8);
  const lines = shown.map((r, i) => {
    const rCmd = evolveCmdPrefix(r.mode || mode);
    const delta=scaled(difference(scoreOf(r,r.best),scoreOf(r,r.baseline)),r.scoreCoord,true);
    return (
      `**${i + 1}.** \`${r.runId}\` · **${r.phase}** · R${r.completedRounds || 0}/${r.maxRounds || "?"} · ` +
      `${scaled(scoreOf(r,r.best),r.scoreCoord)} (${delta})\n` +
      `   \`${rCmd} ${action} --run ${r.runId}${action==="log" && tail ? " --tail "+tail : ""}\``
    );
  });
  if (runs.length > shown.length) {
    lines.push(`*+${runs.length - shown.length} more run(s)*`);
  }
  return buildNoticeCard({
    title: "🧬 Select an Evolution Run",
    subtitle: `Multiple runs found — specify --run ID`,
    template: "indigo",
    body: lines.join("\n\n") || `No runs found. Start one with \`${cmd} <goal>\`.`,
    hint: `Pass \`--run <id>\` explicitly for \`${action}\`.`,
    tags: [{ text: `${runs.length} runs`, color: "blue" }],
    maxCardBytes,
  });
}

export function evolutionDetail(snap, command, tail = 5) {
  const body=detail(snap,command,tail);
  return snap.warning ? snap.warning+"\n"+body : body;
}

function detail(snap,command,tail) {
  const p = snap.projection;
  if (command==="log" && !Array.isArray(p?.events)) return "Event log unavailable for this run";
  if (command === "log") return (p?.events ?? []).slice(-tail)
    .map(e => ["R"+(e.round+1),e.event,e.ticket?.slice(0,8),e.seat!=null?"seat "+e.seat:null,e.verdict,e.status,e.reason].filter(Boolean).join(" · ")).join("\n") || "No committed events";
  if (command === "why") {
    const waiting=(snap.activeTickets ?? []).filter(t=>t.missingEvidence!=null);
    const evidence=waiting.length ? waiting.map(t=>[
      Number.isInteger(t.ordinal) ? "C"+(t.ordinal+1) : t.id.slice(0,8),
      t.missingEvidence==="verifier-panel" ? "panel unavailable" : "seat "+t.missingEvidence,
      t.vetoed && "veto recorded",
    ].filter(Boolean).join(" ")) : [snap.missingEvidence!=null ? "seat "+snap.missingEvidence : null];
    return [snap.phase,snap.reason,...evidence,...(p?.active ?? []).map(t=>t.reason || t.status)]
      .filter(Boolean).join(" · ");
  }
  if (command === "budget") return ["evalCalls","dispatches","activeMs","money"].map(k =>
    k+"  "+(snap.usage?.[k] ?? "unavailable")+" used + "+(p?.reserved?.[k] ?? "unavailable")+" reserved / "+(snap.limits?.[k] ?? "unavailable")+(k==="money"?" "+(snap.limits?.currency ?? ""):""))
    .concat(...["byProvider","byBillingPool"].map(group=>Object.entries(p?.[group] ?? {})
      .map(([key,row])=>group+" "+key+" · "+row.money+" "+snap.limits.currency+" · "+row.dispatches+" dispatches"))).join("\n");
  return [snap.phase, "Round "+snap.round, (snap.best.tag ?? "")+" "+snap.endpoint+" "+scaled(snap.best.endpointScore,snap.endpointCoord),
    "HV "+(snap.best.hv==null ? "unavailable" : formatEvolveScore(snap.best.hv)), "Admitted "+(snap.totalAdmitted ?? "unavailable"), "Vetoed "+(snap.totalVetoed ?? "unavailable")].join("\n");
}

// Group updates carry labels and scores. Only an explicit apply preview may
// disclose the paths that a user must review before confirming the bundle.
export function groupSnapshot(snapshot, preview = false) {
  const ticket = t => t && {...t, hypothesis:"", proposer:"worker", units:[]};
  return {...snapshot, projection:snapshot.projection && {...snapshot.projection,byProvider:{},byBillingPool:{}}, goal:"Scored "+snapshot.mode+" run", repoLabel:"workspace",
    recentGepaLines:[], liveProgress:null, topLessons:[], disputedRules:[], pathsHidden:!preview,
    activeTicket:ticket(snapshot.activeTicket),
    activeTickets:(snapshot.activeTickets ?? []).map(ticket),
    rounds:(snapshot.rounds ?? []).map(r=>({...r, vetoReasons:[], topAdmitted:ticket(r.topAdmitted),
      ticketDetails:(r.ticketDetails ?? []).map(ticket)})),
    finalist:snapshot.finalist && {...ticket(snapshot.finalist), files:preview ? snapshot.finalist.files : []}};
}
