#!/usr/bin/env bash
# Interactive 1-step setup wizard for all-in-1-swarm Feishu mobile control.
# Guides users through:
#   1. Checking/creating a Feishu/Lark bot via `lark-cli config init` (QR code)
#   2. Logging in as Feishu user via `lark-cli auth login` when needed (QR code)
#   3. Auto-fetching your `open_id` via `lark-cli contact +get-user --as user`
#   4. Interactive Q&A for default cwd, allowed workspaces, group mode & streaming
#   5. Configuring headless `agy` CLI permissions (~/.gemini/antigravity-cli/settings.json)
#   6. Safely writing ~/.config/feishu-bridge.env (0600) + running `doctor`
set -euo pipefail

SCRIPT_DIR="$(CDPATH= cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Locate helper script & template whether run from repo root or installed ~/.gemini/config/feishu-bridge
HELPER_SCRIPT=""
TEMPLATE_FILE=""
REPO_ROOT=""

if [[ -f "${SCRIPT_DIR}/feishu-bridge/lib/setup-helpers.mjs" ]]; then
  REPO_ROOT="${SCRIPT_DIR}"
  HELPER_SCRIPT="${SCRIPT_DIR}/feishu-bridge/lib/setup-helpers.mjs"
  TEMPLATE_FILE="${SCRIPT_DIR}/feishu-bridge.env.example"
elif [[ -f "${SCRIPT_DIR}/lib/setup-helpers.mjs" ]]; then
  HELPER_SCRIPT="${SCRIPT_DIR}/lib/setup-helpers.mjs"
  if [[ -f "${SCRIPT_DIR}/feishu-bridge.env.example" ]]; then
    TEMPLATE_FILE="${SCRIPT_DIR}/feishu-bridge.env.example"
  fi
else
  echo "Error: Could not locate feishu-bridge/lib/setup-helpers.mjs relative to ${SCRIPT_DIR}." >&2
  exit 1
fi

ENV_FILE="${FEISHU_BRIDGE_ENV:-${HOME}/.config/feishu-bridge.env}"
AGY_SETTINGS_FILE="${AGY_CLI_SETTINGS_FILE:-${HOME}/.gemini/antigravity-cli/settings.json}"
NON_INTERACTIVE=0
SKIP_START=0
SKIP_AGY_PERMISSIONS=0

usage() {
  cat <<'EOF'
Usage: setup_feishu.sh [options]

One-step guided setup for all-in-1-swarm Feishu mobile control:
  1. Verifies or creates a Feishu/Lark bot via `lark-cli config init` (QR code)
  2. Logs in with your Feishu user identity if `lark-cli whoami` is not user
  3. Auto-fetches your open_id via `lark-cli contact +get-user --as user`
  4. Asks for default workspace (cwd), allowed workspaces, group settings & verbosity
  5. Optionally configures headless `agy` CLI permissions (~/.gemini/antigravity-cli/settings.json)
  6. Writes ~/.config/feishu-bridge.env (mode 0600) and runs `all-in-1-swarm-feishu doctor`

Options:
  --env <path>             Target env file (default: ~/.config/feishu-bridge.env)
  --skip-start             Do not prompt to start `all-in-1-swarm-feishu start` at the end
  --skip-agy-permissions   Skip configuring ~/.gemini/antigravity-cli/settings.json
  --non-interactive        Accept auto-detected values & env/default settings without prompting
  -h, --help               Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "Error: --env requires a path argument." >&2
        exit 2
      fi
      ENV_FILE="$2"
      shift 2
      ;;
    --env=*)
      ENV_FILE="${1#--env=}"
      shift
      ;;
    --skip-start)
      SKIP_START=1
      shift
      ;;
    --skip-agy-permissions)
      SKIP_AGY_PERMISSIONS=1
      shift
      ;;
    --non-interactive)
      NON_INTERACTIVE=1
      SKIP_START=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

find_binary() {
  local name="$1"
  local found=""
  found="$(type -P "${name}" 2>/dev/null || true)"
  if [[ -n "${found}" ]]; then
    printf '%s\n' "${found}"
    return 0
  fi
  for candidate in "/opt/homebrew/bin/${name}" "/usr/local/bin/${name}" "${HOME}/.local/bin/${name}"; do
    if [[ -x "${candidate}" && ! -d "${candidate}" ]]; then
      printf '%s\n' "${candidate}"
      return 0
    fi
  done
  return 0
}

NODE_BIN="${NODE_BIN:-$(find_binary node)}"
LARK_BIN="${LARK_BIN:-${FEISHU_DEFAULT_LARK_BIN:-$(find_binary lark-cli)}}"

if [[ -z "${NODE_BIN}" || ! -x "${NODE_BIN}" ]]; then
  echo "Error: Node.js (>= 20) is required. Please install Node.js first." >&2
  exit 1
fi

if [[ -z "${LARK_BIN}" || ! -x "${LARK_BIN}" ]]; then
  cat >&2 <<'EOF'
Error: `lark-cli` was not found in PATH.

Install the official Feishu/Lark CLI first, then re-run this setup:
  macOS (Homebrew): brew install larksuite/tap/lark-cli
  or see:           https://github.com/larksuite/cli
EOF
  exit 1
fi

# Colors (only when stdout is a TTY)
if [[ -t 1 ]]; then
  C_BOLD=$'\033[1m'
  C_CYAN=$'\033[36m'
  C_GREEN=$'\033[32m'
  C_YELLOW=$'\033[33m'
  C_RED=$'\033[31m'
  C_RESET=$'\033[0m'
else
  C_BOLD="" C_CYAN="" C_GREEN="" C_YELLOW="" C_RED="" C_RESET=""
fi

step() { printf '\n%s==> %s%s\n' "${C_BOLD}${C_CYAN}" "$1" "${C_RESET}"; }
ok()   { printf '%s✓ %s%s\n' "${C_GREEN}" "$1" "${C_RESET}"; }
warn() { printf '%s! %s%s\n' "${C_YELLOW}" "$1" "${C_RESET}"; }
err()  { printf '%s✗ %s%s\n' "${C_RED}" "$1" "${C_RESET}" >&2; }

prompt_input() {
  local label="$1"
  local default_val="${2:-}"
  local reply=""
  if [[ "${NON_INTERACTIVE}" -eq 1 ]]; then
    printf '%s' "${default_val}"
    return 0
  fi
  if [[ -n "${default_val}" ]]; then
    printf '%s [%s]: ' "${label}" "${default_val}" >&2
  else
    printf '%s: ' "${label}" >&2
  fi
  if ! IFS= read -r reply; then
    reply=""
  fi
  reply="${reply#"${reply%%[![:space:]]*}"}"
  reply="${reply%"${reply##*[![:space:]]}"}"
  if [[ -z "${reply}" ]]; then
    printf '%s' "${default_val}"
  else
    printf '%s' "${reply}"
  fi
}

prompt_yn() {
  local label="$1"
  local default_yn="${2:-y}" # y or n
  local hint="[Y/n]"
  if [[ "${default_yn}" == "n" ]]; then
    hint="[y/N]"
  fi
  if [[ "${NON_INTERACTIVE}" -eq 1 ]]; then
    [[ "${default_yn}" == "y" ]]
    return $?
  fi
  local reply=""
  printf '%s %s: ' "${label}" "${hint}" >&2
  if ! IFS= read -r reply; then
    reply=""
  fi
  reply="$(printf '%s' "${reply}" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
  if [[ -z "${reply}" ]]; then
    [[ "${default_yn}" == "y" ]]
    return $?
  fi
  [[ "${reply}" == "y" || "${reply}" == "yes" ]]
}

read_existing_env() {
  local key="$1"
  "${NODE_BIN}" "${HELPER_SCRIPT}" read-env "${ENV_FILE}" "${key}" 2>/dev/null || true
}

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

refresh_lark_auth() {
  local whoami_file="${TMP_DIR}/whoami.json"
  local auth_file="${TMP_DIR}/auth_status.json"
  "${LARK_BIN}" whoami >"${whoami_file}" 2>/dev/null || true
  "${LARK_BIN}" auth status >"${auth_file}" 2>/dev/null || true
  local state_json
  state_json="$("${NODE_BIN}" "${HELPER_SCRIPT}" parse-auth "${whoami_file}" "${auth_file}")"
  LARK_HAS_APP="$(printf '%s' "${state_json}" | "${NODE_BIN}" "${HELPER_SCRIPT}" json-field hasApp)"
  LARK_APP_ID="$(printf '%s' "${state_json}" | "${NODE_BIN}" "${HELPER_SCRIPT}" json-field appId)"
  LARK_BRAND="$(printf '%s' "${state_json}" | "${NODE_BIN}" "${HELPER_SCRIPT}" json-field brand)"
  LARK_WHOAMI_ID="$(printf '%s' "${state_json}" | "${NODE_BIN}" "${HELPER_SCRIPT}" json-field whoamiIdentity)"
  LARK_BOT_READY="$(printf '%s' "${state_json}" | "${NODE_BIN}" "${HELPER_SCRIPT}" json-field botReady)"
  LARK_USER_READY="$(printf '%s' "${state_json}" | "${NODE_BIN}" "${HELPER_SCRIPT}" json-field userReady)"
}

fetch_bot_info() {
  local bot_raw
  bot_raw="$("${LARK_BIN}" api GET /open-apis/bot/v3/info --as bot 2>/dev/null || true)"
  local parsed
  parsed="$(printf '%s' "${bot_raw}" | "${NODE_BIN}" "${HELPER_SCRIPT}" parse-bot)"
  DETECTED_BOT_OPEN_ID="$(printf '%s' "${parsed}" | "${NODE_BIN}" "${HELPER_SCRIPT}" json-field botOpenId)"
  DETECTED_BOT_NAME="$(printf '%s' "${parsed}" | "${NODE_BIN}" "${HELPER_SCRIPT}" json-field appName)"
}

echo ""
printf '%s🐝 all-in-1-swarm Feishu Mobile Setup Wizard%s\n' "${C_BOLD}" "${C_RESET}"
echo "Config file: ${ENV_FILE}"
echo "lark-cli:    ${LARK_BIN}"

# ---------------------------------------------------------------------------
# Step 1: Verify or create Feishu/Lark bot via `lark-cli config init`
# ---------------------------------------------------------------------------
step "Step 1/6: Check Feishu/Lark Bot Configuration"
refresh_lark_auth

if [[ "${LARK_HAS_APP}" != "true" || "${LARK_BOT_READY}" != "true" ]]; then
  warn "No ready Feishu/Lark bot detected (whoami identity: ${LARK_WHOAMI_ID:-none})."
  if [[ "${NON_INTERACTIVE}" -eq 1 ]]; then
    err "Bot identity is not ready. Run \`lark-cli config init --new\` interactively first."
    exit 1
  fi
  echo ""
  echo "  1) Create a new Feishu/Lark bot via QR code (Recommended: lark-cli config init --new)"
  echo "  2) Bind an existing Feishu App ID & App Secret (lark-cli config init)"
  echo ""
  bot_choice="$(prompt_input "Choose setup mode (1 or 2)" "1")"
  if [[ "${bot_choice}" == "2" ]]; then
    "${LARK_BIN}" config init
  else
    "${LARK_BIN}" config init --new
  fi
  refresh_lark_auth
  if [[ "${LARK_BOT_READY}" != "true" ]]; then
    err "Bot identity is still not ready after \`lark-cli config init\`. Please verify with \`lark-cli doctor\`."
    exit 1
  fi
fi

DETECTED_BOT_OPEN_ID=""
DETECTED_BOT_NAME=""
fetch_bot_info
ok "Bot ready: ${DETECTED_BOT_NAME:-Feishu Bot} (app: ${LARK_APP_ID}, brand: ${LARK_BRAND}${DETECTED_BOT_OPEN_ID:+, bot open_id: ${DETECTED_BOT_OPEN_ID}})"

if [[ "${NON_INTERACTIVE}" -eq 0 ]]; then
  if ! prompt_yn "Use this Feishu bot?" "y"; then
    "${LARK_BIN}" config init --new
    refresh_lark_auth
    fetch_bot_info
    ok "Switched bot: ${DETECTED_BOT_NAME:-Feishu Bot} (app: ${LARK_APP_ID})"
  fi
fi

# ---------------------------------------------------------------------------
# Step 2: Ensure Feishu User Identity (QR-code login if whoami != user)
# ---------------------------------------------------------------------------
step "Step 2/6: Check Feishu User Login (for auto-fetching your open_id)"
if [[ "${LARK_WHOAMI_ID}" != "user" && "${LARK_USER_READY}" != "true" ]]; then
  warn "Current lark-cli identity is '${LARK_WHOAMI_ID:-bot}' (no user OAuth session yet)."
  echo "We will open a QR code login (\`lark-cli auth login --domain contact,im\`) so we can automatically read your open_id."
  if [[ "${NON_INTERACTIVE}" -eq 0 ]]; then
    if prompt_yn "Scan QR code to sign in as your Feishu user now?" "y"; then
      if ! "${LARK_BIN}" auth login --domain contact,im; then
        warn "\`lark-cli auth login --domain contact,im\` did not complete. Retrying with default \`lark-cli auth login\`..."
        "${LARK_BIN}" auth login || warn "User login skipped; you can still enter your open_id manually in Step 3."
      fi
      refresh_lark_auth
    fi
  else
    warn "Skipping interactive QR login in --non-interactive mode."
  fi
fi

if [[ "${LARK_USER_READY}" == "true" || "${LARK_WHOAMI_ID}" == "user" ]]; then
  ok "Feishu user identity is ready."
else
  warn "Feishu user identity is still unavailable; will fall back to existing or manual open_id."
fi

# ---------------------------------------------------------------------------
# Step 3: Auto-fetch your open_id via `lark-cli contact +get-user --as user`
# ---------------------------------------------------------------------------
step "Step 3/6: Detect Your Feishu open_id"
EXISTING_OPEN_IDS="$(read_existing_env FEISHU_ALLOWED_OPEN_IDS)"
AUTO_OPEN_ID=""
AUTO_USER_NAME=""

if [[ "${LARK_USER_READY}" == "true" || "${LARK_WHOAMI_ID}" == "user" ]]; then
  user_raw="$("${LARK_BIN}" contact +get-user --as user --json 2>/dev/null || true)"
  user_parsed="$(printf '%s' "${user_raw}" | "${NODE_BIN}" "${HELPER_SCRIPT}" parse-user)"
  user_ok="$(printf '%s' "${user_parsed}" | "${NODE_BIN}" "${HELPER_SCRIPT}" json-field ok)"
  if [[ "${user_ok}" == "true" ]]; then
    AUTO_OPEN_ID="$(printf '%s' "${user_parsed}" | "${NODE_BIN}" "${HELPER_SCRIPT}" json-field openId)"
    AUTO_USER_NAME="$(printf '%s' "${user_parsed}" | "${NODE_BIN}" "${HELPER_SCRIPT}" json-field name)"
    ok "Detected via \`lark-cli contact +get-user --as user\`: ${AUTO_USER_NAME:-Feishu User} (${AUTO_OPEN_ID})"
  else
    warn "Could not extract open_id from \`lark-cli contact +get-user --as user\`."
  fi
fi

PRIMARY_OPEN_ID="${AUTO_OPEN_ID}"
if [[ -z "${PRIMARY_OPEN_ID}" && -n "${EXISTING_OPEN_IDS}" ]]; then
  PRIMARY_OPEN_ID="${EXISTING_OPEN_IDS%%,*}"
fi

if [[ -z "${PRIMARY_OPEN_ID}" ]]; then
  if [[ "${NON_INTERACTIVE}" -eq 1 ]]; then
    err "Unable to determine FEISHU_ALLOWED_OPEN_IDS in --non-interactive mode."
    exit 1
  fi
  while true; do
    PRIMARY_OPEN_ID="$(prompt_input "Enter your Feishu open_id (starts with ou_)" "")"
    if [[ "${PRIMARY_OPEN_ID}" =~ ^ou_[A-Za-z0-9_-]+$ ]]; then
      break
    fi
    err "Invalid open_id format. Expected something like ou_xxxxxxxxxxxxxxxx."
  done
fi

# Merge with any previously authorized open_ids, avoiding duplicates
FINAL_OPEN_IDS="${PRIMARY_OPEN_ID}"
if [[ -n "${EXISTING_OPEN_IDS}" ]]; then
  IFS=',' read -r -a prev_ids <<<"${EXISTING_OPEN_IDS}"
  for prev_id in "${prev_ids[@]}"; do
    prev_id="${prev_id#"${prev_id%%[![:space:]]*}"}"
    prev_id="${prev_id%"${prev_id##*[![:space:]]}"}"
    if [[ -n "${prev_id}" && ",${FINAL_OPEN_IDS}," != *",${prev_id},"* ]]; then
      FINAL_OPEN_IDS="${FINAL_OPEN_IDS},${prev_id}"
    fi
  done
fi

if [[ "${NON_INTERACTIVE}" -eq 0 ]]; then
  extra_ids="$(prompt_input "Authorized Feishu open_id allowlist (comma-separated)" "${FINAL_OPEN_IDS}")"
  FINAL_OPEN_IDS="${extra_ids}"
fi

# ---------------------------------------------------------------------------
# Step 4: Interactive Q&A for Default CWD & Important Settings
# ---------------------------------------------------------------------------
step "Step 4/6: Configure Workspace & Bridge Preferences"

DEFAULT_CWD_INIT="$(read_existing_env FEISHU_DEFAULT_CWD)"
if [[ -z "${DEFAULT_CWD_INIT}" ]]; then
  DEFAULT_CWD_INIT="${PWD}"
fi

while true; do
  CHOSEN_CWD="$(prompt_input "Default project working directory (FEISHU_DEFAULT_CWD)" "${DEFAULT_CWD_INIT}")"
  CHOSEN_CWD="${CHOSEN_CWD/#\~/${HOME}}"
  CHOSEN_CWD="$("${NODE_BIN}" "${HELPER_SCRIPT}" resolve-path "${CHOSEN_CWD}")"
  if [[ -d "${CHOSEN_CWD}" ]]; then
    break
  fi
  if [[ "${NON_INTERACTIVE}" -eq 1 ]]; then
    err "Default working directory does not exist: ${CHOSEN_CWD}"
    exit 1
  fi
  if prompt_yn "Directory '${CHOSEN_CWD}' does not exist yet. Create it?" "y"; then
    mkdir -p "${CHOSEN_CWD}"
    break
  fi
done
ok "Default workspace: ${CHOSEN_CWD}"

EXISTING_WORKSPACES="$(read_existing_env FEISHU_ALLOWED_WORKSPACES)"
DEFAULT_WORKSPACES="${EXISTING_WORKSPACES:-${CHOSEN_CWD}}"
echo "Tip: Set FEISHU_ALLOWED_WORKSPACES to a root folder (e.g. ~/Projects) to switch repos from mobile via /cwd & /new --cwd, or enter '-' to disable remote directory switching."
CHOSEN_WORKSPACES="$(prompt_input "Allowed workspace roots (comma-separated, or '-' to disable)" "${DEFAULT_WORKSPACES}")"
if [[ "${CHOSEN_WORKSPACES}" == "-" ]]; then
  CHOSEN_WORKSPACES=""
elif [[ -n "${CHOSEN_WORKSPACES}" ]]; then
  # Expand leading ~ on each comma-separated path
  resolved_roots=""
  IFS=',' read -r -a root_items <<<"${CHOSEN_WORKSPACES}"
  for r in "${root_items[@]}"; do
    r="${r#"${r%%[![:space:]]*}"}"
    r="${r%"${r##*[![:space:]]}"}"
    [[ -z "${r}" ]] && continue
    r="${r/#\~/${HOME}}"
    r="$("${NODE_BIN}" "${HELPER_SCRIPT}" resolve-path "${r}")"
    if [[ -n "${resolved_roots}" ]]; then
      resolved_roots="${resolved_roots},${r}"
    else
      resolved_roots="${r}"
    fi
  done
  CHOSEN_WORKSPACES="${resolved_roots}"
fi

# Group chat support
EXISTING_ALLOW_GROUPS="$(read_existing_env FEISHU_ALLOW_GROUPS)"
DEFAULT_GROUP_YN="n"
if [[ "${EXISTING_ALLOW_GROUPS}" == "true" ]]; then
  DEFAULT_GROUP_YN="y"
fi

CHOSEN_ALLOW_GROUPS="false"
CHOSEN_BOT_OPEN_ID="${DETECTED_BOT_OPEN_ID:-$(read_existing_env FEISHU_BOT_OPEN_ID)}"
CHOSEN_CHAT_IDS="$(read_existing_env FEISHU_ALLOWED_CHAT_IDS)"

if prompt_yn "Enable group chats (requires @bot mention and explicit chat_id allowlist)?" "${DEFAULT_GROUP_YN}"; then
  CHOSEN_ALLOW_GROUPS="true"
  if [[ -z "${CHOSEN_BOT_OPEN_ID}" ]]; then
    CHOSEN_BOT_OPEN_ID="$(prompt_input "Bot open_id (FEISHU_BOT_OPEN_ID, starts with ou_)" "")"
  else
    CHOSEN_BOT_OPEN_ID="$(prompt_input "Bot open_id (FEISHU_BOT_OPEN_ID)" "${CHOSEN_BOT_OPEN_ID}")"
  fi

  # Offer bot's visible group chats as a numbered list for easy selection
  if [[ "${NON_INTERACTIVE}" -eq 0 ]]; then
    chats_raw="$("${LARK_BIN}" im +chat-list --as bot --json 2>/dev/null || true)"
    chats_json="$(printf '%s' "${chats_raw}" | "${NODE_BIN}" "${HELPER_SCRIPT}" parse-chats)"
    chat_count="$("${NODE_BIN}" -e 'const a = JSON.parse(process.argv[1]); console.log(a.length);' "${chats_json}")"
    if [[ "${chat_count}" -gt 0 ]]; then
      echo "Visible group chats your bot is in:"
      "${NODE_BIN}" -e 'const a = JSON.parse(process.argv[1]); a.forEach((c, i) => console.log(`  ${i+1}) ${c.name} (${c.chatId})`));' "${chats_json}"
      echo "Enter comma-separated numbers (e.g. 1,2) or oc_... chat IDs."
    fi
    raw_chat_pick="$(prompt_input "Allowed group chat IDs (FEISHU_ALLOWED_CHAT_IDS)" "${CHOSEN_CHAT_IDS}")"
    CHOSEN_CHAT_IDS="$("${NODE_BIN}" -e '
      const chats = JSON.parse(process.argv[1]);
      const raw = process.argv[2] || "";
      const out = [];
      for (const tok of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
        if (/^\d+$/.test(tok)) {
          const idx = Number(tok) - 1;
          if (chats[idx]) out.push(chats[idx].chatId);
        } else {
          out.push(tok);
        }
      }
      console.log([...new Set(out)].join(","));
    ' "${chats_json}" "${raw_chat_pick}")"
  fi
else
  CHOSEN_ALLOW_GROUPS="false"
fi

# Worker board card streaming verbosity
EXISTING_BRIEFS="$(read_existing_env FEISHU_STREAM_BRIEFS)"
DEFAULT_BRIEF_CHOICE="1"
case "${EXISTING_BRIEFS}" in
  full) DEFAULT_BRIEF_CHOICE="2" ;;
  skip) DEFAULT_BRIEF_CHOICE="3" ;;
  *)    DEFAULT_BRIEF_CHOICE="1" ;;
esac

if [[ "${NON_INTERACTIVE}" -eq 0 ]]; then
  echo ""
  echo "Worker board card verbosity (FEISHU_STREAM_BRIEFS):"
  echo "  1) compact (Recommended — cards for worker progress/[done]/reviews/blockers; briefs stay on dashboard)"
  echo "  2) full    (Send a threaded card for every worker board post)"
  echo "  3) skip    (Only Live Dashboard + Final Summary card)"
  brief_choice="$(prompt_input "Choose verbosity (1/2/3)" "${DEFAULT_BRIEF_CHOICE}")"
else
  brief_choice="${DEFAULT_BRIEF_CHOICE}"
fi
case "${brief_choice}" in
  2|full) CHOSEN_STREAM_BRIEFS="full" ;;
  3|skip) CHOSEN_STREAM_BRIEFS="skip" ;;
  *)      CHOSEN_STREAM_BRIEFS="compact" ;;
esac

# Auto /all-in-1-swarm prefix
EXISTING_AUTO_PREFIX="$(read_existing_env FEISHU_AUTO_SWARM_PREFIX)"
DEFAULT_PREFIX_YN="y"
if [[ "${EXISTING_AUTO_PREFIX}" == "false" ]]; then
  DEFAULT_PREFIX_YN="n"
fi
if prompt_yn "Automatically prefix fresh /new tasks with '/all-in-1-swarm '?" "${DEFAULT_PREFIX_YN}"; then
  CHOSEN_AUTO_PREFIX="true"
else
  CHOSEN_AUTO_PREFIX="false"
fi

# Optional advanced agy defaults
CHOSEN_AGY_MODEL="$(read_existing_env FEISHU_AGY_MODEL)"
CHOSEN_AGY_EFFORT="$(read_existing_env FEISHU_AGY_EFFORT)"
CHOSEN_AGY_MODE="$(read_existing_env FEISHU_AGY_MODE)"

if [[ "${NON_INTERACTIVE}" -eq 0 ]]; then
  if prompt_yn "Customize advanced agy defaults (model / reasoning effort / mode)?" "n"; then
    CHOSEN_AGY_MODEL="$(prompt_input "FEISHU_AGY_MODEL (blank = agy default)" "${CHOSEN_AGY_MODEL}")"
    CHOSEN_AGY_EFFORT="$(prompt_input "FEISHU_AGY_EFFORT (low|medium|high|xhigh|max, blank = default)" "${CHOSEN_AGY_EFFORT}")"
    CHOSEN_AGY_MODE="$(prompt_input "FEISHU_AGY_MODE (blank = agy default, e.g. accept-edits or auto)" "${CHOSEN_AGY_MODE}")"
  fi
fi

# ---------------------------------------------------------------------------
# Step 5: Configure Headless `agy` CLI Permissions (~/.gemini/antigravity-cli/settings.json)
# ---------------------------------------------------------------------------
step "Step 5/6: Configure Headless agy CLI Permissions"

if [[ "${SKIP_AGY_PERMISSIONS}" -eq 1 ]]; then
  warn "Skipped ${AGY_SETTINGS_FILE} (--skip-agy-permissions)."
else
  agy_perm_json="$("${NODE_BIN}" "${HELPER_SCRIPT}" inspect-agy-settings "${AGY_SETTINGS_FILE}" 2>/dev/null || true)"
  agy_perm_valid="$(printf '%s' "${agy_perm_json}" | "${NODE_BIN}" "${HELPER_SCRIPT}" json-field validJson)"
  agy_perm_configured="$(printf '%s' "${agy_perm_json}" | "${NODE_BIN}" "${HELPER_SCRIPT}" json-field configured)"
  agy_perm_error="$(printf '%s' "${agy_perm_json}" | "${NODE_BIN}" "${HELPER_SCRIPT}" json-field error)"

  if [[ "${agy_perm_valid}" != "true" ]]; then
    warn "Cannot auto-configure ${AGY_SETTINGS_FILE}: ${agy_perm_error:-unable to inspect file}"
    echo "  • Fix or inspect ${AGY_SETTINGS_FILE} manually so headless \`agy\` can call bridge MCP tools."
  elif [[ "${agy_perm_configured}" == "true" ]]; then
    ok "Headless agy CLI permissions already configured in ${AGY_SETTINGS_FILE}."
  else
    echo ""
    echo "Why this is needed (benefit):"
    echo "  • Feishu bridge runs standalone \`agy\` in headless (\`--print\`) mode, which CANNOT show"
    echo "    interactive approval popups."
    echo "  • Under \`agy\`'s default \`request-review\` policy, MCP tools (\`codex-bridge_codex\`,"
    echo "    \`coding-bridge_models\`), non-sandbox commands (bridge CLIs, git, tests), and writes"
    echo "    outside the repo (e.g. ~/.local/share/all-in-1-swarm/state/evolve) are"
    echo "    auto-denied, stalling \`/all-in-1-swarm\` and \`/all-in-1-swarm-evolve\` tasks."
    echo ""
    echo "Policy to merge into ${AGY_SETTINGS_FILE}:"
    echo "  • toolPermission: \"always-proceed\""
    echo "  • allowNonWorkspaceAccess: true"
    echo "  • permissions.allow: [\"mcp(codex-bridge_codex/*)\", \"mcp(coding-bridge_models/*)\"]"
    echo "  • Preserves all existing settings and any \`permissions.deny\` / \`permissions.ask\` rules"
    echo "    (does NOT enable \`--dangerously-skip-permissions\`)."
    echo ""
    echo "Security trade-off (risks to know):"
    echo "  • Applies globally to the standalone \`agy\` CLI (not only Feishu sessions): commands,"
    echo "    out-of-workspace file edits, and those two bridge MCP servers run without prompting"
    echo "    unless explicitly blocked by \`permissions.deny\` or \`permissions.ask\`."
    echo "  • Keep FEISHU_ALLOWED_OPEN_IDS restricted strictly to trusted accounts."
    echo "  • If you choose 'n', ${AGY_SETTINGS_FILE} stays untouched — headless Feishu turns that"
    echo "    call MCP tools or external commands will auto-deny until you add allow-rules manually"
    echo "    or set FEISHU_AGY_DANGEROUSLY_SKIP_PERMISSIONS=true."
    echo ""
    if prompt_yn "Configure headless agy CLI permissions in ${AGY_SETTINGS_FILE}?" "n"; then
      if "${NODE_BIN}" "${HELPER_SCRIPT}" configure-agy-settings "${AGY_SETTINGS_FILE}" --allow-global >/dev/null; then
        ok "Configured headless agy CLI permissions in ${AGY_SETTINGS_FILE} (mode 0600)."
      else
        warn "Failed to update ${AGY_SETTINGS_FILE}; configure it manually if headless turns hit permission denials."
      fi
    else
      warn "Skipped ${AGY_SETTINGS_FILE}. Headless Feishu turns calling MCP tools or non-sandbox commands may auto-deny until permissions.allow is configured."
    fi
  fi
fi

# ---------------------------------------------------------------------------
# Step 6: Write ~/.config/feishu-bridge.env (0600) + Verify with `doctor`
# ---------------------------------------------------------------------------
step "Step 6/6: Save Configuration & Run Health Check"

UPDATES_JSON="$("${NODE_BIN}" -e '
  const payload = {
    FEISHU_ALLOWED_OPEN_IDS: process.argv[1],
    FEISHU_DEFAULT_CWD: process.argv[2],
    FEISHU_ALLOWED_WORKSPACES: process.argv[3],
    FEISHU_ALLOW_GROUPS: process.argv[4],
    FEISHU_BOT_OPEN_ID: process.argv[5],
    FEISHU_ALLOWED_CHAT_IDS: process.argv[6],
    FEISHU_STREAM_BRIEFS: process.argv[7],
    FEISHU_AUTO_SWARM_PREFIX: process.argv[8],
    FEISHU_AGY_MODEL: process.argv[9],
    FEISHU_AGY_EFFORT: process.argv[10],
    FEISHU_AGY_MODE: process.argv[11],
  };
  process.stdout.write(JSON.stringify(payload));
' \
  "${FINAL_OPEN_IDS}" \
  "${CHOSEN_CWD}" \
  "${CHOSEN_WORKSPACES}" \
  "${CHOSEN_ALLOW_GROUPS}" \
  "${CHOSEN_BOT_OPEN_ID}" \
  "${CHOSEN_CHAT_IDS}" \
  "${CHOSEN_STREAM_BRIEFS}" \
  "${CHOSEN_AUTO_PREFIX}" \
  "${CHOSEN_AGY_MODEL}" \
  "${CHOSEN_AGY_EFFORT}" \
  "${CHOSEN_AGY_MODE}")"

printf '%s' "${UPDATES_JSON}" | "${NODE_BIN}" "${HELPER_SCRIPT}" write-env "${ENV_FILE}" "${TEMPLATE_FILE}" >/dev/null
ok "Saved ${ENV_FILE} (mode 0600)."

# Locate bridge CLI (install if needed when running from repo checkout)
BRIDGE_CLI="$(find_binary all-in-1-swarm-feishu)"
if [[ -z "${BRIDGE_CLI}" && -n "${REPO_ROOT}" && -x "${REPO_ROOT}/install.sh" ]]; then
  if [[ "${NON_INTERACTIVE}" -eq 0 ]] && prompt_yn "\`all-in-1-swarm-feishu\` is not installed in ~/.local/bin yet. Run ./install.sh now?" "y"; then
    "${REPO_ROOT}/install.sh"
    BRIDGE_CLI="$(find_binary all-in-1-swarm-feishu)"
  fi
fi

DOCTOR_CMD=()
if [[ -n "${BRIDGE_CLI}" && -x "${BRIDGE_CLI}" ]]; then
  DOCTOR_CMD=("${BRIDGE_CLI}")
elif [[ -n "${REPO_ROOT}" && -f "${REPO_ROOT}/feishu-bridge/bin/all-in-1-swarm-feishu.mjs" ]]; then
  DOCTOR_CMD=("${NODE_BIN}" "${REPO_ROOT}/feishu-bridge/bin/all-in-1-swarm-feishu.mjs")
elif [[ -f "${SCRIPT_DIR}/bin/all-in-1-swarm-feishu.mjs" ]]; then
  DOCTOR_CMD=("${NODE_BIN}" "${SCRIPT_DIR}/bin/all-in-1-swarm-feishu.mjs")
fi

if [[ ${#DOCTOR_CMD[@]} -gt 0 ]]; then
  echo ""
  echo "Running health check (\`all-in-1-swarm-feishu doctor\`)..."
  if LARK_BIN="${LARK_BIN}" "${DOCTOR_CMD[@]}" doctor --env "${ENV_FILE}"; then
    ok "All Feishu bridge health checks passed!"
  else
    warn "Some health checks need attention above."
    echo "  • If \`im_message_receive_v1\` is blocked: enable event \`im.message.receive_v1\` (Long Connection / 长连接) in Feishu Open Platform for app ${LARK_APP_ID}."
    echo "  • Then re-run: all-in-1-swarm-feishu doctor"
  fi
fi

echo ""
printf '%sSetup complete!%s\n' "${C_BOLD}${C_GREEN}" "${C_RESET}"
echo "  • Start listening:   all-in-1-swarm-feishu start"
echo "  • Re-check health:   all-in-1-swarm-feishu doctor"
echo "  • Re-run wizard:     all-in-1-swarm-feishu setup"
echo "  • Mobile commands:   /new <task> · /resume · /status · /board · /stop"

if [[ "${SKIP_START}" -eq 0 && "${NON_INTERACTIVE}" -eq 0 && ${#DOCTOR_CMD[@]} -gt 0 ]]; then
  echo ""
  if prompt_yn "Start listening for Feishu messages right now?" "y"; then
    exec env LARK_BIN="${LARK_BIN}" "${DOCTOR_CMD[@]}" start --env "${ENV_FILE}"
  fi
fi
