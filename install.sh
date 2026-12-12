#!/usr/bin/env bash
set -euo pipefail

DATA_DIR="${ALL_IN_1_SWARM_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/all-in-1-swarm}"
[[ "$DATA_DIR" == /* ]] || DATA_DIR="$PWD/$DATA_DIR"
SCRIPT_SOURCE="${BASH_SOURCE[0]:-}"
SCRIPT_DIR=""
if [[ -n "${SCRIPT_SOURCE}" && "${SCRIPT_SOURCE}" != bash && "${SCRIPT_SOURCE}" != - && -f "${SCRIPT_SOURCE}" ]]; then
  SCRIPT_DIR="$(CDPATH= cd "$(dirname "${SCRIPT_SOURCE}")" && pwd)"
fi

if [[ -n "${SCRIPT_DIR}" && -d "${SCRIPT_DIR}/plugins/codex-bridge" && -d "${SCRIPT_DIR}/skills/all-in-1-swarm" ]]; then
  REPO_DIR="${SCRIPT_DIR}"
else
  if ! command -v git >/dev/null 2>&1; then
    echo "Error: Git is required to install all-in-1-swarm outside a local checkout." >&2
    exit 1
  fi

  INSTALL_DIR="$DATA_DIR/source"
  [[ ! -L "$INSTALL_DIR" ]] || exit 1
  REPO_URL="${ALL_IN_1_SWARM_REPO:-https://github.com/MaxInGaussian/all-in-1-swarm.git}"
  REPO_REF="${ALL_IN_1_SWARM_REF:-main}"
  if [[ "${INSTALL_DIR}" != /* ]]; then
    INSTALL_DIR="${PWD}/${INSTALL_DIR}"
  fi

  if [[ -d "${INSTALL_DIR}/.git" ]]; then
    [[ "$(git -C "$INSTALL_DIR" remote get-url origin)" == "$REPO_URL" && -f "$INSTALL_DIR/evolve-engine/lib/machine.mjs" ]] || {
      echo "Refusing unrelated checkout at $INSTALL_DIR" >&2
      exit 1
    }
    WORKTREE_STATUS="$(git -C "${INSTALL_DIR}" status --porcelain)"
    if [[ -z "${WORKTREE_STATUS}" ]]; then
      git -C "${INSTALL_DIR}" fetch --depth 1 -- origin "${REPO_REF}"
      git -C "$INSTALL_DIR" cat-file -e FETCH_HEAD:evolve-engine/lib/machine.mjs
      git -C "$INSTALL_DIR" checkout --detach FETCH_HEAD
    else
      echo "Warning: ${INSTALL_DIR} has local changes. Using this checkout as-is." >&2
    fi
  else
    mkdir -p "$(dirname "${INSTALL_DIR}")"
    [[ ! -e "$INSTALL_DIR" ]] || { echo "Refusing existing source directory" >&2; exit 1; }
    stage="$(mktemp -d "$DATA_DIR/.source-XXXXXXXX")"
    trap 'if [[ -d "$stage" && ! -L "$stage" ]]; then rm -rf -- "$stage"; fi' EXIT
    git clone --no-checkout --depth 1 -- "$REPO_URL" "$stage"
    git -C "$stage" fetch --depth 1 -- origin "$REPO_REF"
    git -C "$stage" checkout --detach FETCH_HEAD
    [[ -f "$stage/evolve-engine/lib/machine.mjs" ]] || exit 1
    git -C "$stage" rev-parse --verify 'HEAD^{commit}' >/dev/null
    [[ ! -e "$INSTALL_DIR" && ! -L "$INSTALL_DIR" ]] || exit 1
    mv "$stage" "$INSTALL_DIR"
    trap - EXIT
  fi
  REPO_DIR="${INSTALL_DIR}"
fi

AGY_CONFIG_DIR="${HOME}/.gemini/config"
PLUGINS_DIR="${AGY_CONFIG_DIR}/plugins"
SKILLS_DIR="${AGY_CONFIG_DIR}/skills"
FEISHU_BRIDGE_DIR="${AGY_CONFIG_DIR}/feishu-bridge"
EVOLVE_ENGINE_DIR="${AGY_CONFIG_DIR}/evolve-engine"
ENV_FILE="${HOME}/.config/coding-bridge.env"
FEISHU_ENV_FILE="${HOME}/.config/feishu-bridge.env"

find_binary() {
  local path
  path="$(type -P "$1")" || return 0
  if [[ "${path}" != /* ]]; then
    path="${PWD}/${path}"
  fi
  printf '%s\n' "${path}"
}

NODE_BIN="$(find_binary node)"
if [[ -z "$NODE_BIN" ]] || ! "$NODE_BIN" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)'; then
  echo "Node.js 20 or newer is required" >&2
  exit 1
fi
[[ ! -L "$ENV_FILE" && ! -L "$FEISHU_ENV_FILE" ]] || { echo "Refusing symlink credentials" >&2; exit 1; }
CODEX_BIN="$(find_binary codex)"
CLAUDE_BIN="$(find_binary claude)"

resolve_optional_binary() {
  local explicit="$1"
  local default_name="$2"
  if [[ -n "${explicit}" ]]; then
    if [[ "${explicit}" != */* ]]; then
      find_binary "${explicit}"
    elif [[ "${explicit}" != /* ]]; then
      printf '%s\n' "${PWD}/${explicit}"
    else
      printf '%s\n' "${explicit}"
    fi
  else
    find_binary "${default_name}"
  fi
}

AGY_BIN="$(resolve_optional_binary "${AGY_BIN:-}" agy)"
LARK_BIN="$(resolve_optional_binary "${LARK_BIN:-}" lark-cli)"
# An explicit override is authoritative, including when it points to a missing file.
if [[ -n "${GROK_BIN:-}" ]]; then
  if [[ "${GROK_BIN}" != */* ]]; then
    GROK_BIN="$(find_binary "${GROK_BIN}")"
  elif [[ "${GROK_BIN}" != /* ]]; then
    GROK_BIN="${PWD}/${GROK_BIN}"
  fi
else
  GROK_BIN=""
  for candidate in "${HOME}/.grok/bin/grok" "${HOME}/.local/bin/grok" "$(find_binary grok)" /opt/homebrew/bin/grok /usr/local/bin/grok; do
    if [[ -n "${candidate}" && -x "${candidate}" && ! -d "${candidate}" ]]; then
      GROK_BIN="${candidate}"
      break
    fi
  done
fi

CURSOR_EXPLICIT="${CURSOR_BIN:-${CURSOR_AGENT_BIN:-}}"
if [[ -n "${CURSOR_EXPLICIT}" ]]; then
  if [[ "${CURSOR_EXPLICIT}" != */* ]]; then
    CURSOR_BIN="$(find_binary "${CURSOR_EXPLICIT}")"
  elif [[ "${CURSOR_EXPLICIT}" != /* ]]; then
    CURSOR_BIN="${PWD}/${CURSOR_EXPLICIT}"
  else
    CURSOR_BIN="${CURSOR_EXPLICIT}"
  fi
else
  CURSOR_BIN=""
  for candidate in \
    "${HOME}/.local/bin/cursor-agent" \
    "${HOME}/.cursor/bin/cursor-agent" \
    "$(find_binary cursor-agent)" \
    /opt/homebrew/bin/cursor-agent \
    /usr/local/bin/cursor-agent \
    "${HOME}/.local/bin/agent" \
    "${HOME}/.cursor/bin/agent"; do
    if [[ -n "${candidate}" && -x "${candidate}" && ! -d "${candidate}" ]]; then
      CURSOR_BIN="${candidate}"
      break
    fi
  done
fi

# An explicit override is authoritative, including when it points to a missing file.
if [[ -n "${DEVIN_BIN:-}" ]]; then
  if [[ "${DEVIN_BIN}" != */* ]]; then
    DEVIN_BIN="$(find_binary "${DEVIN_BIN}")"
  elif [[ "${DEVIN_BIN}" != /* ]]; then
    DEVIN_BIN="${PWD}/${DEVIN_BIN}"
  fi
else
  DEVIN_BIN=""
  for candidate in "${HOME}/.local/bin/devin" "$(find_binary devin)" /opt/homebrew/bin/devin /usr/local/bin/devin; do
    if [[ -n "${candidate}" && -x "${candidate}" && ! -d "${candidate}" ]]; then
      DEVIN_BIN="${candidate}"
      break
    fi
  done
fi

if [[ -z "${NODE_BIN}" ]]; then
  echo "Error: Node.js (>= 20) not found in PATH. Please install Node.js first." >&2
  exit 1
fi

echo "==> Installing all-in-1-swarm from ${REPO_DIR}"
echo "    node:     ${NODE_BIN}"
echo "    codex:    ${CODEX_BIN:-not found (install with: npm i -g @openai/codex)}"
echo "    claude:   ${CLAUDE_BIN:-not found (install with: npm i -g @anthropic-ai/claude-code)}"
echo "    grok:     ${GROK_BIN:-not found}"
echo "    cursor:   ${CURSOR_BIN:-not found}"
echo "    devin:    ${DEVIN_BIN:-not found}"
echo "    lark-cli: ${LARK_BIN:-not found (optional — required for Feishu mobile bridge)}"

mkdir -p "${PLUGINS_DIR}" "${SKILLS_DIR}"
if [[ ! -d "${HOME}/.config" ]]; then
  mkdir -m 700 -p "${HOME}/.config"
fi

# 5. Initialize ~/.config/coding-bridge.env (never overwrite existing keys)
if [[ -L "$ENV_FILE" ]]; then exit 1
elif [[ -f "${ENV_FILE}" ]]; then
  chmod 600 "${ENV_FILE}"
  echo "==> Kept existing ${ENV_FILE} (mode 0600)."
elif [[ -e "${ENV_FILE}" || -L "${ENV_FILE}" ]]; then
  echo "Error: Expected a regular credentials file at ${ENV_FILE}." >&2
  exit 1
else
  (
    umask 077
    set -o noclobber
    cat < "${REPO_DIR}/coding-bridge.env.example" > "${ENV_FILE}"
  )
  chmod 600 "${ENV_FILE}"
  echo "==> Created ${ENV_FILE} (mode 0600). Edit it to add your API keys."
fi

# 5b. Initialize ~/.config/feishu-bridge.env (never overwrite existing config or follow symlinks)
if [[ -f "${REPO_DIR}/feishu-bridge.env.example" ]]; then
  if [[ -L "${FEISHU_ENV_FILE}" ]]; then
    echo "Error: Expected a regular config file at ${FEISHU_ENV_FILE}, found symlink." >&2
    exit 1
  elif [[ -f "${FEISHU_ENV_FILE}" ]]; then
    chmod 600 "${FEISHU_ENV_FILE}"
    echo "==> Kept existing ${FEISHU_ENV_FILE} (mode 0600)."
  elif [[ -e "${FEISHU_ENV_FILE}" ]]; then
    echo "Error: Expected a regular config file at ${FEISHU_ENV_FILE}." >&2
    exit 1
  else
    (
      umask 077
      set -o noclobber
      cat < "${REPO_DIR}/feishu-bridge.env.example" > "${FEISHU_ENV_FILE}"
    )
    chmod 600 "${FEISHU_ENV_FILE}"
    echo "==> Created ${FEISHU_ENV_FILE} (mode 0600). Edit it to enable Feishu mobile control."
  fi
fi

# The shared installer validates staged plugins, entrypoints and shims before publication.
export CODEX_BIN CLAUDE_BIN GROK_BIN CURSOR_BIN DEVIN_BIN
FEISHU_DEFAULT_AGY_BIN="$AGY_BIN" FEISHU_DEFAULT_LARK_BIN="$LARK_BIN" \
  ALL_IN_1_SWARM_DIR="$DATA_DIR" "$NODE_BIN" "$REPO_DIR/evolve-engine/bin/admin.mjs" install "$REPO_DIR"

echo ""
echo "Done! Next steps:"
echo "  1. Authenticate Codex OAuth (no OPENAI_API_KEY needed):  codex login"
echo "  2. Optional: sign in to Grok / Cursor / Devin CLI OAuth: grok login | cursor-agent login | devin auth login"
echo "  3. Add API keys for Anthropic-compatible models in:      ${ENV_FILE}"
echo "  4. Start a new Antigravity chat and run:                 /all-in-1-swarm <your task>"
echo "  5. Optional Feishu mobile control (1-step guided setup): all-in-1-swarm-feishu setup (or ./setup_feishu.sh)"
echo "  6. Start a scored improvement run:                     /all-in-1-swarm-evolve or /all-in-1-swarm-optimize"
