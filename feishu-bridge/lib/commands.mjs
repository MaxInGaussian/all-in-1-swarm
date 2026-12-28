/**
 * IM event sanitization and slash-command parser with Chinese aliases
 * and full-width slash tolerance.
 */

const COMMAND_ALIASES = new Map([
  ["new", "new"],
  ["新任务", "new"],
  ["新建", "new"],
  ["resume", "resume"],
  ["继续", "resume"],
  ["恢复", "resume"],
  ["sessions", "sessions"],
  ["session", "sessions"],
  ["会话", "sessions"],
  ["列表", "sessions"],
  ["status", "status"],
  ["状态", "status"],
  ["board", "board"],
  ["看板", "board"],
  ["stop", "stop"],
  ["停止", "stop"],
  ["cancel", "cancel"],
  ["取消", "cancel"],
  ["cwd", "cwd"],
  ["目录", "cwd"],
  ["model", "model"],
  ["模型", "model"],
  ["help", "help"],
  ["帮助", "help"],
]);

const ROLECAST_SLOT_RE = /^[1-9]\d{0,2}$/;
const ROLECAST_ALIAS_RE = /^[a-z][a-z0-9_-]{1,39}$/;
const ROLECAST_TOKEN = `(?:(?:de)?allocate-rolecast|list-rolecasts?|edit-rolecast|rolecasts?|(?:rolecast-?)?[1-9]\\d{0,2}|rolecast-[a-z][a-z0-9_-]{1,39})`;
const ROLECAST_SPACE_TOKEN = `(?:(?:de)?allocate-rolecast|list-rolecasts?|edit-rolecast|rolecasts?|rolecast-?[1-9]\\d{0,2}|rolecast-[a-z][a-z0-9_-]{1,39}|(?:--|[\\u2014\\u2013])rolecast(?:=|\\s|$))`;
const SWARM_COLON_SUB_RE = new RegExp(
  `^(\\/all-in-1-swarm)\\s+[:：]\\s*(?=(?:evolve|optimize|${ROLECAST_TOKEN})(?:\\s|$|[:：]))`,
  "i"
);
const EVOLVE_COLON_SUB_RE = new RegExp(
  `^(\\/(?:all-in-1-swarm[-:]\\s*)?(?:evolve|optimize))\\s+[:：]\\s*(?=${ROLECAST_TOKEN}(?:\\s|$))`,
  "i"
);
const SWARM_COMMAND = new RegExp(
  `^[/／](?:all-in-1-swarm(?:[-:：]\\s*(?:evolve|optimize)(?:[:：]\\s*${ROLECAST_TOKEN}|\\s+${ROLECAST_SPACE_TOKEN})?|[:：]\\s*${ROLECAST_TOKEN})?|swarm|(?:evolve|optimize)(?:[:：]\\s*${ROLECAST_TOKEN}|\\s+${ROLECAST_SPACE_TOKEN})?)(?:\\s|$)`,
  "i"
);
const EVOLVE_COLON_ROLECAST = /^\/(?:all-in-1-swarm[-:]\s*)?(evolve|optimize):\s*(\S+)(?:\s+([\s\S]*))?$/i;
const EVOLVE_COMMAND = /^\/(?:all-in-1-swarm[-:]\s*)?(evolve|optimize)(?:\s+([\s\S]*))?$/i;
const SAFE_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const FORBIDDEN_IM_FLAGS = new Set(["--state-dir", "--repo", "--input"]);

function parseRolecastRefToken(token, { allowBareSlot = false } = {}) {
  if (!token) return "";
  const hasPrefix = /^rolecast-?/.test(token);
  const ref = hasPrefix ? token.replace(/^rolecast-?/, "") : token;
  if (ROLECAST_SLOT_RE.test(ref) && (hasPrefix || allowBareSlot)) return ref;
  if (token.startsWith("rolecast-") && ROLECAST_ALIAS_RE.test(ref)) return ref;
  return "";
}

export function isSafeRunId(value) {
  if (typeof value !== "string") return false;
  if (!SAFE_RUN_ID_RE.test(value)) return false;
  if (value.includes("..") || value === "init.lock") return false;
  return true;
}

function normalizeMobileCommandText(rawText) {
  let text = typeof rawText === "string" ? rawText.trim() : "";
  if (!text) return "";
  // Strip wrapping inline backticks common when copying commands on mobile.
  if (text.length >= 2 && text.startsWith("`") && text.endsWith("`") && !text.slice(1, -1).includes("`")) {
    text = text.slice(1, -1).trim();
  }
  // Normalize full-width leading slash `／` (common on mobile Chinese IMEs).
  if (text.startsWith("\uFF0F")) {
    text = "/" + text.slice(1);
  }
  return text
    .replace(SWARM_COLON_SUB_RE, "$1:")
    .replace(/^(\/all-in-1-swarm)：/i, "$1:")
    .replace(EVOLVE_COLON_SUB_RE, "$1:")
    .replace(/^(\/(?:all-in-1-swarm[-:]\s*)?(?:evolve|optimize))：/i, "$1:");
}

function normalizeLeadingFlagToken(token) {
  // Mobile IMEs frequently autocorrect `--run` into `—run` (em-dash) or `–run` (en-dash).
  if (/^[\u2014\u2013][A-Za-z]/.test(token)) {
    return "--" + token.slice(1);
  }
  return token;
}

/**
 * Parse `/all-in-1-swarm-evolve` or `/all-in-1-swarm-optimize` into a typed command.
 * Returns null if `rawText` is not an evolve/optimize command.
 */
export function parseEvolveCommand(rawText) {
  const text = normalizeMobileCommandText(rawText);
  let mode = "";
  let rest = "";
  let rolecast = "";
  let seenRolecast = false;

  const colonMatch = text.match(EVOLVE_COLON_ROLECAST);
  if (colonMatch) {
    mode = colonMatch[1].toLowerCase();
    const colonTok = colonMatch[2];
    const afterColon = (colonMatch[3] || "").trim();
    if (colonTok === "allocate-rolecast" || colonTok === "deallocate-rolecast" || colonTok === "edit-rolecast") {
      return null;
    }
    if ((colonTok === "rolecast" || colonTok === "rolecasts" || colonTok === "list-rolecast" || colonTok === "list-rolecasts") && !afterColon) {
      return null;
    }
    const ref = parseRolecastRefToken(colonTok, { allowBareSlot: true });
    if (!ref || !afterColon) {
      return null;
    }
    rolecast = ref;
    seenRolecast = true;
    rest = afterColon;
  } else {
    const match = text.match(EVOLVE_COMMAND);
    if (!match) return null;

    mode = match[1].toLowerCase();
    rest = (match[2] || "").trim();
    if (!rest) {
      return {
        type: "evolve",
        mode,
        subcommand: "help",
        runId: "",
        args: "",
        error: "",
        raw: text,
      };
    }
  }

  // Peek first token to disambiguate subcommands vs natural goals.
  const firstSplit = extractFirstToken(rest);
  const firstLower = firstSplit.token.toLowerCase();
  const afterFirst = firstSplit.rest.trim();

  let subcommand = "start";
  let tail = rest;

  if (!seenRolecast) {
    if (firstSplit.token === "allocate-rolecast" || firstSplit.token === "deallocate-rolecast" || firstSplit.token === "edit-rolecast") {
      return null;
    }
    if ((firstSplit.token === "rolecast" || firstSplit.token === "rolecasts" || firstSplit.token === "list-rolecast" || firstSplit.token === "list-rolecasts") && !afterFirst) {
      return null;
    }
    const spaceRef = parseRolecastRefToken(firstSplit.token, { allowBareSlot: false });
    if (spaceRef) {
      if (!afterFirst) return null;
      rolecast = spaceRef;
      seenRolecast = true;
      tail = afterFirst;
    } else if (["status","log","report","why","budget"].includes(firstLower) || firstLower === "stop" || firstLower === "apply") {
      // Only treat as subcommand when followed by EOL or a flag token (--..., —..., –...),
      // so goals like `/all-in-1-swarm-optimize status endpoint latency` or `apply caching` route as `start`.
      if (!afterFirst || /^(?:--|[\u2014\u2013][A-Za-z])/.test(afterFirst)) {
        subcommand = firstLower;
        tail = afterFirst;
      }
    } else if (firstLower === "resume") {
      subcommand = "resume";
      tail = afterFirst;
    }
  }

  let runId = "";
  let seenRun = false, count = null;
  let remainder = tail;
  const positional = [];

  while (remainder) {
    const { token, rest: nextRest } = extractFirstToken(remainder);
    if (!token) break;
    const normalized = normalizeLeadingFlagToken(token);

    if (normalized.startsWith("--")) {
      const eqIdx = normalized.indexOf("=");
      const flagName = (eqIdx >= 0 ? normalized.slice(0, eqIdx) : normalized).toLowerCase();
      const inlineVal = eqIdx >= 0 ? normalized.slice(eqIdx + 1) : null;

      if (FORBIDDEN_IM_FLAGS.has(flagName)) {
        return {
          type: "evolve",
          mode,
          subcommand,
          runId: "",
          args: "",
          error: `Option \`${flagName}\` is not allowed from Feishu IM.`,
          raw: text,
        };
      }

      if (flagName === "--tail" && subcommand === "log") {
        const value = inlineVal === null ? extractFirstToken(nextRest.trim()) : {token:inlineVal,rest:nextRest};
        if (count !== null || !/^[1-9]\d?$|^100$/.test(value.token)) return {type:"evolve",mode,subcommand,
          runId:"",args:"",error:"Use --tail 1 to 100 once.",raw:text};
        count=Number(value.token);
        remainder=value.rest.trim();
        continue;
      }
      if (flagName === "--run") {
        if (seenRun) {
          return {
            type: "evolve",
            mode,
            subcommand,
            runId: "",
            args: "",
            error: "Duplicate `--run` option.",
            raw: text,
          };
        }
        seenRun = true;
        let val = "";
        if (inlineVal !== null) {
          val = inlineVal.trim();
          remainder = nextRest;
        } else {
          const valTok = extractFirstToken(nextRest);
          if (!valTok.token || normalizeLeadingFlagToken(valTok.token).startsWith("--")) {
            return {
              type: "evolve",
              mode,
              subcommand,
              runId: "",
              args: "",
              error: "Missing run ID after `--run`.",
              raw: text,
            };
          }
          val = valTok.token.trim();
          remainder = valTok.rest;
        }
        if (!isSafeRunId(val)) {
          return {
            type: "evolve",
            mode,
            subcommand,
            runId: "",
            args: "",
            error: `Invalid run ID \`${val}\`. Use 1-128 characters matching \`[A-Za-z0-9][A-Za-z0-9_.-]*\` (no \`..\`).`,
            raw: text,
          };
        }
        runId = val;
        continue;
      }

      if (flagName === "--rolecast") {
        if (subcommand !== "start") {
          return {
            type: "evolve",
            mode,
            subcommand,
            runId: "",
            args: "",
            error: `Option \`--rolecast\` is only supported when starting a new \`/all-in-1-swarm:${mode}\` run.`,
            raw: text,
          };
        }
        if (seenRolecast) {
          return {
            type: "evolve",
            mode,
            subcommand,
            runId: "",
            args: "",
            error: "Duplicate `--rolecast` option.",
            raw: text,
          };
        }
        seenRolecast = true;
        let val = "";
        if (inlineVal !== null) {
          val = inlineVal.trim();
          remainder = nextRest;
        } else {
          const valTok = extractFirstToken(nextRest);
          if (!valTok.token || normalizeLeadingFlagToken(valTok.token).startsWith("--")) {
            return {
              type: "evolve",
              mode,
              subcommand,
              runId: "",
              args: "",
              error: "Missing Rolecast slot or alias after `--rolecast`.",
              raw: text,
            };
          }
          val = valTok.token.trim();
          remainder = valTok.rest;
        }
        const normalizedRef = parseRolecastRefToken(val, { allowBareSlot: true }) || (ROLECAST_ALIAS_RE.test(val) ? val : "");
        if (!normalizedRef) {
          return {
            type: "evolve",
            mode,
            subcommand,
            runId: "",
            args: "",
            error: `Invalid Rolecast reference \`${val}\`. Use a slot number (1-999) or alias (lowercase letters, digits, \`-\`, \`_\`).`,
            raw: text,
          };
        }
        rolecast = normalizedRef;
        continue;
      }

      if (subcommand !== "start") {
        return {
          type: "evolve",
          mode,
          subcommand,
          runId: "",
          args: "",
          error: `Unknown option \`${flagName}\` for \`/all-in-1-swarm-${mode} ${subcommand}\`.`,
          raw: text,
        };
      }
      // In `start`, check remainder for forbidden IM flags before keeping goal text opaque.
      const forbiddenInRemainder = remainder.match(
        /(?:^|\s)(--(?:state-dir|repo|input)|[\u2014\u2013](?:state-dir|repo|input))(?:=|\s|$)/i
      );
      if (forbiddenInRemainder) {
        const badFlag = normalizeLeadingFlagToken(forbiddenInRemainder[1]).toLowerCase();
        return {
          type: "evolve",
          mode,
          subcommand,
          runId: "",
          args: "",
          error: `Option \`${badFlag}\` is not allowed from Feishu IM.`,
          raw: text,
        };
      }
      positional.push(remainder);
      break;
    }

    if (subcommand === "start") {
      // Check if forbidden flags appear later in start goal? Only reject explicit `--state-dir`/`--repo`/`--input`
      // tokens if they appear as standalone CLI flags in the goal.
      const forbiddenMatch = remainder.match(/(?:^|\s)(--(?:state-dir|repo|input)|[\u2014\u2013](?:state-dir|repo|input))(?:=|\s|$)/i);
      if (forbiddenMatch) {
        const badFlag = normalizeLeadingFlagToken(forbiddenMatch[1]).toLowerCase();
        return {
          type: "evolve",
          mode,
          subcommand,
          runId: "",
          args: "",
          error: `Option \`${badFlag}\` is not allowed from Feishu IM.`,
          raw: text,
        };
      }
      positional.push(remainder);
      break;
    }

    if (subcommand === "resume") {
      const forbiddenMatch = remainder.match(/(?:^|\s)(--(?:state-dir|repo|input)|[\u2014\u2013](?:state-dir|repo|input))(?:=|\s|$)/i);
      if (forbiddenMatch) {
        const badFlag = normalizeLeadingFlagToken(forbiddenMatch[1]).toLowerCase();
        return {
          type: "evolve",
          mode,
          subcommand,
          runId: "",
          args: "",
          error: `Option \`${badFlag}\` is not allowed from Feishu IM.`,
          raw: text,
        };
      }
      positional.push(remainder);
      break;
    }

    // status / stop / apply do not accept extra positional arguments after flags.
    return {
      type: "evolve",
      mode,
      subcommand,
      runId: "",
      args: "",
      error: `Unexpected argument \`${token}\` for \`/all-in-1-swarm-${mode} ${subcommand}\`.`,
      raw: text,
    };
  }

  const finalArgs = positional.join(" ").trim();
  if (subcommand === "start" && !finalArgs) {
    if (rolecast && !runId) {
      return null;
    }
    return {
      type: "evolve",
      mode,
      subcommand,
      runId: "",
      args: "",
      error: `Missing goal text for \`/all-in-1-swarm-${mode}\`. Provide a goal or use \`status\`, \`resume\`, \`stop\`, or \`apply\`.`,
      raw: text,
    };
  }

  return {
    type: "evolve",
    mode,
    subcommand,
    runId,
    args: finalArgs,
    ...(rolecast ? { rolecast } : {}),
    ...(subcommand === "log" ? {tail:count ?? 5} : {}),
    error: "",
    raw: text,
  };
}

/**
 * Strip Feishu @mention placeholders (`@_user_1`, `@BotName` including CJK names)
 * and normalize whitespace around the cleaned message text.
 */
export function stripMentions(content, mentions = []) {
  let text = typeof content === "string" ? content : "";
  let strippedLeading = false;

  if (Array.isArray(mentions) && mentions.length > 0) {
    // Sort keys descending by length so `@_user_10` is stripped before `@_user_1`.
    const keys = [...new Set(
      mentions
        .map((m) => (typeof m?.key === "string" ? m.key : ""))
        .filter(Boolean)
    )].sort((a, b) => b.length - a.length);

    for (const key of keys) {
      const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const keyRe = /@\w+\d$/.test(key)
        ? new RegExp(`${escapedKey}(?!\\d)`, "gu")
        : new RegExp(escapedKey, "gu");
      if (new RegExp(`^\\s*${escapedKey}(?!\\d)`, "u").test(text)) {
        strippedLeading = true;
      }
      text = text.replace(keyRe, " ");
    }

    // Sort names descending by length so `@Bot 2` is stripped before `@Bot`.
    const names = [...new Set(
      mentions
        .map((m) => (typeof m?.name === "string" ? m.name : ""))
        .filter(Boolean)
    )].sort((a, b) => b.length - a.length);

    const trailBoundary = "(?=$|[\\s,，.。、:：;；!！?？/／)）」』》～…])";
    for (const name of names) {
      const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`^\\s*@${escapedName}${trailBoundary}`, "u").test(text)) {
        strippedLeading = true;
      }
      // Lookbehind avoids stripping email-like tokens (`foo@Bot`) while allowing CJK-adjacent mentions (`你好@机器人`).
      text = text.replace(new RegExp(`(?<![\\w.@])@${escapedName}${trailBoundary}`, "gu"), " ");
    }
  }

  // Strip any residual `@_user_N` tokens without corrupting longer numbers (`(?<!\d)` / `(?!\d)`).
  if (/^\s*@_user_\d+(?!\d)/u.test(text)) {
    strippedLeading = true;
  }
  text = text.replace(/@_user_\d+(?!\d)/gu, " ");
  text = text.replace(/^[ \t]+|[ \t]+$/g, "").trim();

  // Strip separator punctuation & closing brackets left right after a leading @bot mention
  // (e.g. "@飞书助手，/stop", "@飞书助手）／停止") without eating standalone sentence punctuation like "? " or "！急".
  if (strippedLeading) {
    text = text.replace(/^[,，:：;；)）」』》]+\s*/u, "").trim();
  }
  return text;
}

/**
 * Fail-closed check: verifies a Feishu group message explicitly mentions `botOpenId`
 * in its structured `mentions` array. Returns false if `botOpenId` is unset.
 */
export function hasStructuredBotMention(event, botOpenId = "") {
  if (!botOpenId || typeof botOpenId !== "string") return false;
  const mentions = Array.isArray(event?.mentions) ? event.mentions : [];
  if (mentions.length === 0) return false;
  return mentions.some((m) => m && typeof m === "object" && m.id === botOpenId);
}

function extractFirstToken(str) {
  const s = str.trimStart();
  if (!s) return { token: "", rest: "" };
  const quote = s[0];
  if (quote === '"' || quote === "'") {
    const end = s.indexOf(quote, 1);
    if (end > 0) {
      return { token: s.slice(1, end), rest: s.slice(end + 1).trimStart() };
    }
  }
  const space = s.search(/\s/);
  if (space === -1) return { token: s, rest: "" };
  return { token: s.slice(0, space), rest: s.slice(space + 1).trimStart() };
}

const SAFE_MODEL_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const VALID_MODEL_EFFORTS = new Set(["none", "low", "medium", "high", "xhigh", "max"]);
const MODEL_RESET_TOKENS = new Set(["reset", "default", "默认", "重置"]);

function parseModelArgs(rest) {
  const trimmed = String(rest || "").trim();
  if (!trimmed) {
    return { model: "", effort: "", effortExplicit: false, reset: false, error: "" };
  }

  let remainder = trimmed;
  let explicitEffort = "";
  let effortExplicit = false;
  const positional = [];

  while (remainder) {
    const { token, rest: nextRest } = extractFirstToken(remainder);
    if (!token) break;
    const normalized = normalizeLeadingFlagToken(token);

    if (normalized.startsWith("--")) {
      const eqIdx = normalized.indexOf("=");
      const flagName = (eqIdx >= 0 ? normalized.slice(0, eqIdx) : normalized).toLowerCase();
      const inlineVal = eqIdx >= 0 ? normalized.slice(eqIdx + 1) : null;
      if (flagName !== "--effort") {
        return {
          model: "",
          effort: "",
          effortExplicit: false,
          reset: false,
          error: `Unknown option \`${flagName}\` for \`/model\`. Supported: \`--effort <none|low|medium|high|xhigh|max>\`.`,
        };
      }
      let val = "";
      if (inlineVal !== null) {
        val = inlineVal.trim().toLowerCase();
        remainder = nextRest;
      } else {
        const valTok = extractFirstToken(nextRest);
        if (!valTok.token || normalizeLeadingFlagToken(valTok.token).startsWith("--")) {
          return {
            model: "",
            effort: "",
            effortExplicit: false,
            reset: false,
            error: "Missing value after `--effort`. Expected one of: `none`, `low`, `medium`, `high`, `xhigh`, `max`.",
          };
        }
        val = valTok.token.trim().toLowerCase();
        remainder = valTok.rest;
      }
      if (!VALID_MODEL_EFFORTS.has(val)) {
        return {
          model: "",
          effort: "",
          effortExplicit: false,
          reset: false,
          error: `Invalid effort \`${val}\`. Expected one of: \`none\`, \`low\`, \`medium\`, \`high\`, \`xhigh\`, \`max\`.`,
        };
      }
      explicitEffort = val;
      effortExplicit = true;
      continue;
    }

    positional.push(token.trim());
    remainder = nextRest;
  }

  if (positional.length === 1 && !effortExplicit && MODEL_RESET_TOKENS.has(positional[0].toLowerCase())) {
    return { model: "", effort: "", effortExplicit: false, reset: true, error: "" };
  }

  let model = "";
  let effort = explicitEffort;

  if (positional.length > 0) {
    // Allow trailing effort token (e.g. `/model gemini-4-hydrogen medium` or `/model gemini 4 hydrogen medium`).
    const lastLower = positional[positional.length - 1].toLowerCase();
    if (!effortExplicit && positional.length >= 2 && VALID_MODEL_EFFORTS.has(lastLower)) {
      effort = lastLower;
      effortExplicit = true;
      positional.pop();
    }
    // Join multi-token natural model names like `gemini 4 hydrogen` -> `gemini-4-hydrogen`.
    model = positional.join("-").replace(/-+/g, "-").toLowerCase();
    if (!SAFE_MODEL_SLUG_RE.test(model)) {
      return {
        model: "",
        effort: "",
        effortExplicit: false,
        reset: false,
        error: `Invalid model identifier \`${model}\`. Example: \`/model gemini-4-hydrogen medium\` or \`/model gemini-4-hydrogen-medium\`.`,
      };
    }
  }

  return { model, effort, effortExplicit, reset: false, error: "" };
}

function parseNewArgs(rest) {
  const trimmed = rest.trim();
  if (!trimmed) return { cwd: "", task: "", cwdError: "" };

  let cwd = "";
  let remainder = trimmed;
  let sawCwdFlag = false;

  if (remainder.startsWith("--cwd=")) {
    sawCwdFlag = true;
    remainder = remainder.slice("--cwd=".length);
    if (!remainder || /^\s/.test(remainder)) {
      return { cwd: "", task: "", cwdError: "Missing path value after `--cwd=`." };
    }
    const extracted = extractFirstToken(remainder);
    cwd = extracted.token;
    remainder = extracted.rest;
  } else if (/^--cwd(?:\s+|$)/.test(remainder)) {
    sawCwdFlag = true;
    remainder = remainder.replace(/^--cwd\s*/, "");
    const extracted = extractFirstToken(remainder);
    cwd = extracted.token;
    remainder = extracted.rest;
  }

  if (sawCwdFlag && !cwd.trim()) {
    return { cwd: "", task: "", cwdError: "Missing path value after `--cwd`." };
  }

  return { cwd: cwd.trim(), task: remainder.trim(), cwdError: "" };
}

/**
 * Parse sanitized user text into a structured command or natural message.
 */
export function parseCommand(rawText) {
  const text = normalizeMobileCommandText(rawText);
  if (!text) {
    return { type: "empty", raw: "" };
  }

  const evolve = parseEvolveCommand(text);
  if (evolve) {
    return evolve;
  }

  if (SWARM_COMMAND.test(text)) {
    return {
      type: "message",
      text,
      explicitSwarm: true,
      raw: text,
    };
  }

  if (text.startsWith("/")) {
    const match = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
    if (match) {
      const cmdToken = match[1].toLowerCase();
      const rest = (match[2] || "").trim();
      const canonical = COMMAND_ALIASES.get(cmdToken);
      if (canonical) {
        switch (canonical) {
          case "new": {
            const { cwd, task, cwdError } = parseNewArgs(rest);
            const nestedEvolve = task ? parseEvolveCommand(task) : null;
            return { type: "new", cwd, task, cwdError, evolve: nestedEvolve, raw: text };
          }
          case "resume": {
            const first = rest.split(/\s+/)[0] || "";
            return { type: "resume", target: first, raw: text };
          }
          case "board": {
            const count = rest ? Number.parseInt(rest.split(/\s+/)[0], 10) : 8;
            return {
              type: "board",
              limit: Number.isFinite(count) && count > 0 ? Math.min(count, 20) : 8,
              raw: text,
            };
          }
          case "cwd": {
            const { token } = extractFirstToken(rest);
            return { type: "cwd", path: token, raw: text };
          }
          case "model": {
            const parsedModel = parseModelArgs(rest);
            return { type: "model", ...parsedModel, raw: text };
          }
          default:
            return { type: canonical, args: rest, raw: text };
        }
      }
    }
  }

  return {
    type: "message",
    text,
    explicitSwarm: false,
    raw: text,
  };
}

export function buildFreshSessionPrompt(userText, { autoSwarmPrefix = true } = {}) {
  const trimmed = String(userText || "").trim();
  if (!trimmed) return "";
  if (!autoSwarmPrefix) return trimmed;
  const normalized = normalizeMobileCommandText(trimmed);
  if (SWARM_COMMAND.test(normalized)) return normalized;
  return `/all-in-1-swarm ${trimmed}`;
}

export function buildScopeKey({ botProfile = "default", chatId, chatType, senderId, threadId = "" }) {
  const base = `${botProfile}:${chatId}:${senderId}`;
  if (chatType === "group") {
    return `${base}:${threadId || "main"}`;
  }
  return base;
}
