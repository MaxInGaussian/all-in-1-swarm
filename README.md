<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<div align="center">
  <h1>🐝 all-in-1-swarm</h1>
  <p><strong>One slash command turns Antigravity's native <code>/swarm</code> into a multi-model engineering team using your existing subscriptions — OpenAI Codex, Claude Max, Grok (xAI/SuperGrok), Cursor Agent CLI, Devin CLI, GLM, MiniMax, DeepSeek, Kimi, Qwen, MiMo, Hy4, OpenRouter &amp; custom providers. Zero OAuth proxies, zero npm dependencies.</strong></p>
</div>

<p align="center">
  <a href="https://github.com/MaxInGaussian/all-in-1-swarm/actions/workflows/validate.yml"><img src="https://github.com/MaxInGaussian/all-in-1-swarm/actions/workflows/validate.yml/badge.svg" alt="CI status"></a>
  <a href="https://github.com/MaxInGaussian/all-in-1-swarm/releases"><img src="https://img.shields.io/github/v/release/MaxInGaussian/all-in-1-swarm?color=blue" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/npm%20deps-0-brightgreen" alt="Zero npm dependencies">
  <a href="https://github.com/MaxInGaussian/all-in-1-swarm/stargazers"><img src="https://img.shields.io/github/stars/MaxInGaussian/all-in-1-swarm?style=social" alt="GitHub stars"></a>
</p>

<p align="center">
  <img src="assets/demo-swarm.svg" alt="all-in-1-swarm live split-screen multi-model orchestration demo" width="900">
  <br>
  <em>Left: <code>/all-in-1-swarm</code> live terminal flow · Right: <code>agy</code> Commander Bee dispatching parallel provider bees &amp; cross-model verification</em>
</p>

## Before installing

Install Git and Node.js 20+ and sign in to the CLIs you plan to use. Provider requests can incur charges. Codex read-only uses the vendor sandbox. Coding readonly can rely on tool restrictions or advisory plan mode. Use OS isolation for untrusted code. Feishu global permission changes require explicit opt-in.

Remote installs use ~/.local/share/all-in-1-swarm/source/ and state/{evolve,feishu}/ under the same parent. Legacy state is copied once and retained. Local checkouts stay in place. Evolve uses adaptive islands for discovery. Optimize adjusts the edit radius around an eligible incumbent. Set config.schema_version to 3 for these policies. Feishu accepts /evolve and /optimize with status, log, report, why, budget, stop, resume and apply.

Both worker bridges default to read-only access. Request `sandbox: "workspace-write"` for Codex or `mode: "edit"` for coding-bridge explicitly when editing. The init example contains a fresh private coordinator key. Keep it outside your repo, complete the interview and replace the example runner, hashes and preflight before planning.

```sh
all-in-1-swarm doctor
all-in-1-swarm version
all-in-1-swarm refresh-binaries
all-in-1-swarm-evolve doctor
all-in-1-swarm-evolve schema init
all-in-1-swarm-evolve example --mode optimize
all-in-1-swarm-evolve plan --input /path/to/private-init.json
all-in-1-swarm-evolve log --run ID --tail 5
all-in-1-swarm-evolve report --run ID
# all-in-1-swarm uninstall --keep-state
```

## ⚡ 30-Second Quick Start

**macOS / Linux:**

```bash
curl -fsSL https://raw.githubusercontent.com/MaxInGaussian/all-in-1-swarm/main/install.sh | bash
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/MaxInGaussian/all-in-1-swarm/main/install.ps1 | iex
# Or from a local clone (pass -AddToPath to add %USERPROFILE%\.local\bin to User PATH):
.\install.ps1 -AddToPath
```

1. **Sign in via official CLIs** — `codex login` for ChatGPT Plus/Pro, `claude login` for Claude Pro/Max, `grok login` for Grok on your xAI/SuperGrok subscription (install the official `grok` CLI first — `curl -fsSL https://x.ai/cli/install.sh | bash` or `npm install -g @xai-official/grok`; use `grok login --device-auth` on headless machines), `cursor-agent login` for the official Cursor Agent CLI (`cursor-agent` / `agent`), and `devin auth login` for Cognition's official Devin CLI (`devin`) — and/or add API keys in `~/.config/coding-bridge.env` (`chmod 600`).
2. **Restart/reload Antigravity** so the plugins and Swarm skills are discovered.
3. **Invoke the swarm:**

```text
/all-in-1-swarm Refactor auth + billing, add unit tests, and ship a 1536x1024 login hero at assets/login-hero.png
```

Prefer explicit assignment? Name the bees:

```text
/all-in-1-swarm Codex handles backend, Claude reviews security, GLM builds UI
```

The installer copies both bridge plugins into `~/.gemini/config/plugins/`, pins absolute binary
paths for `node` / `codex` / `claude` (and `grok` / `cursor-agent` / `devin` when detected), writes the
`~/.local/bin/{codex-bridge,coding-bridge}` and `~/.local/bin/all-in-1-swarm-evolve` CLI shims, installs the evolution engine, symlinks the three Swarm skills,
and seeds `~/.config/coding-bridge.env` at `0600` — never overwriting credentials you already have.

### What you get on the first run

- **A genuinely heterogeneous team** — Codex, Claude, Grok (xAI/SuperGrok OAuth), Cursor Agent CLI (multi-model under one Cursor subscription), Devin CLI (SWE-family + frontier models under one Devin subscription), GLM, MiniMax, DeepSeek, Kimi, Qwen, MiMo, Hy4, OpenRouter, native Gemini, plus any custom gateway you add later.
- **True parallelism** — every coding bee edits its own isolated `workspace: "share"` copy and reports over the live Swarm Message Board.
- **Adversarial verification** — use an independent reviewer and run the real tests. Choose a different family when it adds value and is ready. Independent samples from one family are also valid.
- **Specialized routing** — web search stays on Antigravity's native Google Search; raster images go to Codex `image_gen`.
- **Graceful degradation & native `/swarm` fallback** — fresh preflight on every run skips unlogged-in OAuth or missing-key providers (never spawning broken workers), and falls back seamlessly to Antigravity's original native `/swarm` if zero external providers are ready.

## 🚀 What's New in v2.2 — Unified `/all-in-1-swarm:<subcommand>`, Rolecast (Swarm + Evolve + Optimize) & Interactive Slot Management

The `v2.x` series unifies all sub-features under `/all-in-1-swarm:<subcommand>` (keeping legacy `/all-in-1-swarm-evolve` and `/all-in-1-swarm-optimize` 100% compatible), introduces **Rolecast** reusable worker division-of-labor memory across **Swarm, Evolve, and Optimize** with `/all-in-1-swarm:list-rolecast` slot occupancy inspection and in-place interactive editing (`/all-in-1-swarm:edit-rolecast`), adds **non-blocking async bridge jobs** (`codex_start`/`coding_agent_start` + `*_jobs`/`*_log`/`*_cancel`), routes `/swarm` external-bridge workers through the installed CLI launchers (`codex-bridge` / `coding-bridge`), and keeps native **Swarm UI** (`swarm_pane` + `open_board` + `@monitor`) clean across upgrades.

| Entrypoint | Purpose |
| :--- | :--- |
| `/all-in-1-swarm <task>` | Run a multi-model native Swarm with live Swarm UI Overview & Message Board |
| `/all-in-1-swarm:allocate-rolecast [N] <division>` | Save a reusable multi-stage / parallel worker division into slot `N` (`1..999`, or lowest free slot) |
| `/all-in-1-swarm:list-rolecast` *(alias `:rolecasts`)* | Inspect all occupied Rolecast slots (`1..999`, scope, stages, last used, next free slot) and interactively edit any saved Rolecast |
| `/all-in-1-swarm:edit-rolecast <N\|alias> [changes]` | Edit an existing Rolecast's stages, models, efforts, guardrails, scope, alias, `profile`, or slot number in place |
| `/all-in-1-swarm:<N> <task>` *(or `/all-in-1-swarm:rolecast<N> <task>`)* | Recall Rolecast `#N` and execute `<task>` with its exact stages, models, efforts & guardrails |
| `/all-in-1-swarm:deallocate-rolecast <N\|alias>` | Remove a saved Rolecast slot without renumbering other slots |
| `/all-in-1-swarm:evolve <goal>` *(or `:evolve:<N>`, legacy `/all-in-1-swarm-evolve`)* | Scored multi-island discovery over a frozen baseline (with scoped Rolecast support) |
| `/all-in-1-swarm:optimize <goal>` *(or `:optimize:<N>`, legacy `/all-in-1-swarm-optimize`)* | Focused trust-region refinement around a working baseline (with scoped Rolecast support) |

## 🎭 Rolecast — Reusable Division-of-Labor Memory (`1 + 1 > 2`)

<p align="center">
  <img src="assets/demo-rolecast.svg" alt="Rolecast reusable multi-model workflow demo: neon-astra-5step achieving 1 + 1 &gt; 2" width="900">
  <br>
  <em>Left: save once with <code>/all-in-1-swarm:allocate-rolecast 1</code> (or auto-save) and recall anytime via <code>/all-in-1-swarm:1</code> · Right: <code>neon-astra-5step</code> 5-stage Neon × Astra baton with blockers-only review guardrail (<code>1 + 1 &gt; 2</code>)</em>
</p>

**Rolecast** (*Role + Cast*, coined by `all-in-1-swarm`) lets you save proven multi-model team splits — stages, parallel lanes, model/effort pins, permission modes, and **per-stage behavioral guardrails** — into durable local slots (`1..999`, preserved across upgrades under `state/rolecasts.json`) and recall them with `/all-in-1-swarm:<N>`.

### Why Rolecast? Officially Tested Best-ROI Example: `neon-astra-5step` (`1 + 1 > 2`)

Even the strongest single coding model isn't optimal at every phase of engineering. In our testing, pairing **GPT-6.3-Astra (High)** with **Gemini 4 Neon (High)** outperforms running solo **GPT-6.3-Astra (High)** on both **outcome quality and cost/speed efficiency**:

- **Gemini 4 Neon (High)** grasps priorities fast and lays out crisp, focused architectures — though its direct code generation is less solid than GPT-6.3-Astra.
- **GPT-6.3-Astra (High)** writes rock-solid, low-bug code — yet when drafting a design from scratch it easily gets lost in details (long, sprawling specs), and when reviewing without guardrails it tends to nitpick across a dozen low-ROI patch rounds.
- **Combined into Rolecast #1 (`neon-astra-5step`)**, each model only does what it is best at, with an explicit guardrail keeping review razor-sharp:

| Stage | Role | Worker | Guardrail / Why |
| :---: | :--- | :--- | :--- |
| 1 | **Draft Spec** | `Gemini 4 Neon (High)` | Fast priority capture, concise architecture |
| 2 | **Spec Review** | `GPT-6.3-Astra (High)` | *"Approve unless a blocking bug exists — no nitpicking"* |
| 3 | **Finalize Spec** | `Gemini 4 Neon (High)` | Crisp integration of genuine blockers only |
| 4 | **Implement & Test** | `GPT-6.3-Astra (High)` | Stable, low-bug production code + tests |
| 5 | **Independent Acceptance** | `Gemini 4 Neon (High)` | Thorough verification & sign-off |

Save it once and reuse it forever on any task:

```text
/all-in-1-swarm:allocate-rolecast 1 Use Gemini 4 Neon (high) to draft the spec, GPT-6.3-Astra (high) to review (approve unless there is a blocking bug — no nitpicking), Gemini 4 Neon (high) to finalize the spec, GPT-6.3-Astra (high) to implement & test, and Gemini 4 Neon (high) to verify & accept
/all-in-1-swarm:1 Build OAuth token refresh with race-free locking and unit tests
/all-in-1-swarm:list-rolecast
/all-in-1-swarm:edit-rolecast 1 Switch Stage 2 reviewer to Claude Opus (high) and change scope to all
/all-in-1-swarm:rolecast1
/all-in-1-swarm:deallocate-rolecast 1
```

- **Slot Occupancy & Interactive Editing (`/all-in-1-swarm:list-rolecast` & `:edit-rolecast`)**: Run `/all-in-1-swarm:list-rolecast` anytime to see every occupied slot (`1..999`), its scope (`swarm`/`evolve`/`optimize`/`all`), worker stages, last-used time, and the next free slot — then pick any saved Rolecast right from the prompt to inspect or edit its models, efforts, guardrails, alias, scope, `profile`, or slot number (preserving creation & MRU history via atomic `all-in-1-swarm rolecast edit`). You can also edit directly in one line with `/all-in-1-swarm:edit-rolecast <N|alias> <changes>` (or scoped `:evolve:list-rolecast` / `:optimize:list-rolecast`).

- **Smart Rolecast Auto-Picker**: When you run plain `/all-in-1-swarm <task>` (or `/all-in-1-swarm:evolve <goal>` / `/all-in-1-swarm:optimize <goal>`) without specifying a division, it automatically reuses any compatible Rolecast already active in the current session — or, in a fresh session with saved Rolecasts for that mode, prompts you with your **3 most recently used Rolecasts** (defaulting `(Recommended)` to the most recently used one, plus an auto-route option) in your input language.
- **Zero-friction Auto-Save UX**: Whenever you intentionally describe a new multi-model division in natural language alongside a task (or Evolve/Optimize worker/verifier split), Swarm executes without interrupting upfront, then automatically offers to save your division as the next free Rolecast `#n` — **in the same language you wrote** — showing the exact recall command to replay it next time. On Feishu/headless sessions, the offer is appended to the final reply and only saved after explicit follow-up confirmation.
- **Also works in Evolve & Optimize** (`--scope evolve`, `--scope optimize`, or `--scope all`): save reusable proposer arms (`structural_rewrite`, `reflective_diff`, `pareto_explore` + `focus_metric`, `research`), independent blind verifier panels, and `profile` defaults (`slots`, `research_mode`, `verifier_seats`) while keeping every run's baseline, evaluator, and frozen contract separate:

```text
/all-in-1-swarm:evolve:allocate-rolecast 2 Codex (high) for structural_rewrite & reflective_diff, Neon (high) for on-demand research, Claude OAuth as blind verifier (2 slots)
/all-in-1-swarm:evolve:2 Raise rubric accuracy while keeping latency flat
/all-in-1-swarm:optimize:allocate-rolecast 3 Codex (high) reflective_diff + Claude blind verifier (1 slot)
/all-in-1-swarm:optimize:3 Cut p95 parser latency without changing output
/all-in-1-swarm:evolve:list-rolecast
/all-in-1-swarm:evolve:edit-rolecast 2 Increase slots to 3 and add a second blind verifier seat
```

- Sending `/all-in-1-swarm:<N>`, `/all-in-1-swarm:evolve:<N>`, or `/all-in-1-swarm:optimize:<N>` with no task/goal inspects the saved Rolecast without executing or reserving a run. Full aliases, locking, scopes, and CLI usage: [Rolecast protocol](skills/all-in-1-swarm/references/rolecast-protocol.md).

## Scored evolution and optimization

Use `/all-in-1-swarm:evolve` *(or `/all-in-1-swarm-evolve`)* to explore different ways to improve an artifact. Use `/all-in-1-swarm:optimize` *(or `/all-in-1-swarm-optimize`)* to make focused improvements to a working baseline with a tighter default search budget.

```text
/all-in-1-swarm:evolve Explore changes to the prompt templates that raise rubric scores while preserving the output schema
/all-in-1-swarm:evolve:2 Explore changes using saved Evolve Rolecast #2 (or `--rolecast 2`)
/all-in-1-swarm:optimize Reduce median parser latency while preserving output and memory limits
/all-in-1-swarm:optimize:3 Tighten parser latency using saved Optimize Rolecast #3
```

A Socratic interview pins the baseline, mutable scope, evaluator, invariants, and budget before the first proposal. The 16-item gate requires overall ambiguity `A <= 0.20` and evaluation ambiguity `Eval <= 0.25`, along with pinned prerequisites. Desktop asks one question at a time. Feishu, headless sessions, and `--fast` batch questions under the same gate.

The **ShinkaEvolve × GEPA × Swarm** loop uses a search archive and parent selection, reflection on public cases and diagnostics, and heterogeneous Swarm workers. The local engine supports deterministic, paired statistical, and rubric-based evaluation. A candidate needs a passing replay and unanimous votes from its assigned verifier panel before admission. The finalist must also pass a sealed release evaluation. Repository changes are applied only on request.

| Sub-intent | Effect |
| --- | --- |
| `/all-in-1-swarm:evolve status --run ID` | Show the durable phase, budget, pending evidence, and release state. |
| `/all-in-1-swarm:evolve resume --run ID` | Refresh provider readiness and continue. A deadlock requires clarification of the disputed rules. |
| `/all-in-1-swarm:evolve stop --run ID` | Pause the run so it can resume later. |
| `/all-in-1-swarm:evolve apply --run ID` | Apply the exact release-ready bundle after checking for repository drift. |

The same sub-intents work with `/all-in-1-swarm:optimize` (and legacy `/all-in-1-swarm-evolve` / `/all-in-1-swarm-optimize`). In Feishu, `feishu-bridge` supports the complete evolve/optimize lifecycle: batched multi-turn plain-text interviews, automatic active-run tracking per chat (`--run ID` optional once tracked, still honored when explicit), live per-round score progression cards (baseline → round best + delta, admitted/vetoed summary, and budget), deadlock/verifier alerts, and a final Summary & Best Pick card (`content_sha256`, changed file paths, and explicit `apply` confirmation — never auto-applied). Standalone `/status`, `/resume`, and `/stop` operate on the Feishu conversation (with `/status` showing active evolve progress). To pause a run during an active turn, send `/stop` first to abort that turn, then send `/all-in-1-swarm:evolve stop [--run ID]` (or the optimize equivalent) to pause the durable engine run.

Both skills use the zero-dependency `all-in-1-swarm-evolve` CLI on Node 20 or later. The optimizer initializes it with `config.mode: "optimize"`. From the run's repository, use `all-in-1-swarm-evolve status --run ID --json` or `all-in-1-swarm-evolve report --run ID --json`. A run initialized with `--state-dir` needs the same state directory on subsequent calls. From a checkout, the entry point is `node evolve-engine/bin/all-in-1-swarm-evolve.mjs`. For setup and all subcommands, see the [interview protocol](skills/all-in-1-swarm-evolve/references/interview-protocol.md) and [engine reference](skills/all-in-1-swarm-evolve/references/algorithm-spec.md).

## Why not just use `/swarm`?

| Capability | Native `/swarm` | **`all-in-1-swarm`** |
| :--- | :--- | :--- |
| **Model Diversity** | Gemini family only | **15 built-in external providers (`codex` + 14 `coding-bridge` built-ins) + native Gemini + unlimited custom `<PREFIX>_*`** |
| **Subscription Reuse** | Antigravity quota only | Reuses existing **ChatGPT Plus/Pro, Claude Pro/Max, Grok (xAI/SuperGrok), Cursor Agent CLI, Devin CLI, & CN/Global Coding Plans** |
| **Auth & Official CLI Safety** | N/A | Invokes official local `codex`, `claude`, `grok` (`grok-build`), `cursor-agent` (`agent`), and `devin` CLIs directly — **no third-party OAuth reverse proxies, no token scraping** |
| **Cross-Model Review** | Same model family reviews itself | **Independent `@verifier` fix loops**, cross-family when appropriate, on real diffs + real test suites |
| **Specialized Routing** | One model for everything | Web search pinned to **Antigravity native Google Search**; raster image gen prioritized to **Codex `image_gen`** |
| **Swarm Child-Worker MCP** | MCP blocked inside child workers | **Dual-mode MCP + `~/.local/bin/{codex-bridge,coding-bridge}` CLI shims** sidestep child-worker MCP restrictions transparently |
| **Mobile IM Control** | Desktop CLI / IDE only | **Built-in Feishu (`lark-cli`) Mobile Bridge** — `/new`, `/resume` picker, iterative follow-ups & real-time color-coded Swarm Board Interactive Cards |
| **Runtime Footprint** | — | **Zero npm dependencies** — pure Node.js stdlib, single-file ESM bridges |

You keep every native superpower — live Swarm Board, Graph replay, `workspace: "share"` parallel
isolation, `@monitor` stall recovery, multi-turn `thread_id` fix loops. You just stop being limited
to a single model family.

## 🐝 Meet the Swarm

<p align="center"><img src="assets/banner.png" alt="all-in-1-swarm Q-style multi-model swarm banner" width="840"></p>

**15 built-in external providers** — `codex` (ChatGPT OAuth) + **14 `coding-bridge` built-in
providers** — plus native Gemini & Google Search, plus unlimited custom `<PREFIX>_*` endpoints:

| Provider | Auth | Default model | Best at |
| :--- | :--- | :--- | :--- |
| `codex` | ChatGPT OAuth | Configured Codex CLI model (e.g. `gpt-6.2-sol`) | Deep coding, strict review, raster images |
| `claude-oauth` | Claude Pro/Max | CLI default | Long-context architecture & audits |
| `grok-oauth` | xAI/SuperGrok OAuth (`grok login`) | CLI default *(or `GROK_OAUTH_MODEL`)* | Architecture, code & debug with fast reasoning — no API-key billing |
| `cursor-oauth` | Cursor OAuth (`cursor-agent login`) | CLI default *(or `CURSOR_OAUTH_MODEL` / per-call slug)* | Multi-model coding & cross-model review under a single Cursor subscription |
| `devin-oauth` | Devin OAuth (`devin auth login`) | CLI default *(or `DEVIN_OAUTH_MODEL`)* | Agentic coding with SWE-family + frontier models, repo-scale refactors & independent review under one Devin subscription |
| `anthropic` | API key | `claude-opus-5-5` | Hard reasoning, spec writing |
| `xai` | API key (`XAI_API_KEY`, pay-as-you-go) | `grok-4.7` | Fast iteration, broad coverage |
| `glm` | API key | `glm-5.4` | CN/Global coding-plan workhorse |
| `minimax` | API key | `MiniMax-M4` | Parallel UI & feature tracks |
| `deepseek` | API key | `deepseek-flash` | Cheap, fast test generation |
| `kimi` | API key | `kimi-k3.1-pro` | Huge-context refactors |
| `qwen` | API key | `qwen4-max` | Multilingual docs & code |
| `mimo` | API key | `mimo-v2.6-pro` | Token-plan throughput |
| `hy4` | API key | `hy4` | Tencent Cloud plan tasks |
| `openrouter` | Bearer | `anthropic/claude-sonnet-5.5` | Any model slug on demand |
| `gemini` | Native | Antigravity default | Search, orchestration, shell workers |

Everything is exposed as `@<provider>-worker` bees. API providers are hot-reloaded from
`~/.config/coding-bridge.env` and verified by configuration fingerprint via a cached
`POST <BASE_URL>/v1/messages` probe; the OAuth providers are detected from their official CLI sessions
(`claude auth status` for `claude-oauth`, `grok models` for `grok-oauth`, `cursor-agent status` for `cursor-oauth`, `devin auth status` for `devin-oauth`) and never need an API key.

## Real workflows to try

```text
/all-in-1-swarm Migrate this repo to ESM, keep tests green, and have a second model verify every diff
```

```text
/all-in-1-swarm Kimi refactors the legacy parser, DeepSeek writes characterization tests, Codex reviews security
```

```text
/all-in-1-swarm Research the current OAuth device-flow spec, then implement it and generate a 1536x1024 hero image
```

Explicit assignments always override automatic routing; leave them out and the Coordinator picks
bees from the verified provider list based on capability, context size, and current load.

---

<details>
<summary><strong>All 15 Built-In Providers, Default Models &amp; Global/China Endpoints</strong></summary>

<br>

| Provider *(aliases)* | Auth Mode | Default Model | Global Endpoint | China / Plan Endpoint |
| :--- | :--- | :--- | :--- | :--- |
| **`codex`** | ChatGPT OAuth (`codex login`) | Configured Codex CLI model (e.g. `gpt-6.2-sol`) | Local Codex CLI | — |
| **`claude-oauth`** *(claude)* | Native `claude login` | Claude CLI default *(or `CLAUDE_OAUTH_MODEL`)* | First-party Anthropic | — |
| **`grok-oauth`** *(grok-build, xai-oauth)* | Native `grok login` (xAI/SuperGrok subscription) | `grok` CLI default *(or `GROK_OAUTH_MODEL`)* | Local `grok` (`grok-build`) CLI | — |
| **`cursor-oauth`** *(cursor, cursor-agent, cursor-cli)* | Native `cursor-agent login` (Cursor subscription) | Cursor CLI default *(or `CURSOR_OAUTH_MODEL`)* | Local `cursor-agent` (`agent`) CLI | — |
| **`devin-oauth`** *(devin, devin-cli)* | Native `devin auth login` (Devin subscription) | Devin CLI default *(or `DEVIN_OAUTH_MODEL`)* | Local `devin` CLI | — |
| **`anthropic`** *(claude-api)* | `api_key` (`--bare`) | `claude-opus-5-5` | `https://api.anthropic.com` | — |
| **`xai`** *(grok)* | `api_key` (`--bare`, `XAI_API_KEY` pay-as-you-go) | `grok-4.7` | `https://api.x.ai` | — |
| **`glm`** *(zai, zhipu)* | `api_key` (`--bare`) | `glm-5.4` | `https://api.z.ai/api/anthropic` | CN `https://open.bigmodel.cn/api/anthropic` |
| **`minimax`** | `api_key` (`--bare`) | `MiniMax-M4` | `https://api.minimax.io/anthropic` | CN `https://api.minimaxi.com/anthropic` |
| **`deepseek`** | `api_key` (`--bare`) | `deepseek-flash` | `https://api.deepseek.com/anthropic` | — |
| **`kimi`** *(moonshot)* | `api_key` (`--bare`) | `kimi-k3.1-pro` | `https://api.moonshot.ai/anthropic` | CN `https://api.moonshot.cn/anthropic` |
| **`qwen`** *(dashscope)* | `api_key` (`--bare`) | `qwen4-max` | `https://dashscope-intl.aliyuncs.com/apps/anthropic` | CN `https://dashscope.aliyuncs.com/apps/anthropic` |
| **`mimo`** *(xiaomi)* | `api_key` (`--bare`) | `mimo-v2.6-pro` | `https://api.xiaomimimo.com/anthropic` | Token Plan `https://token-plan-{cn,sgp,ams}.xiaomimimo.com/anthropic` |
| **`hy4`** *(hunyuan, tencent)* | `api_key` (`--bare`) | `hy4` | `https://tokenhub.tencentmaas.com/plan/anthropic` | — |
| **`openrouter`** *(or)* | `bearer` | `anthropic/claude-sonnet-5.5` | `https://openrouter.ai/api` | — |

**Notes**

- **`claude-oauth`** is enabled automatically whenever `claude auth status` reports `loggedIn: true`. It coexists cleanly with the `anthropic` API-key provider in the same swarm. Set `CLAUDE_OAUTH_ENABLED=false` to opt out.
- **`grok-oauth`** (aliases `grok-build`, `xai-oauth`; worker `@grok-oauth-worker`) uses your **xAI/SuperGrok subscription** through the official `grok` (`grok-build`) CLI — no API key and no API-key billing. It is enabled automatically as soon as the `grok` binary is found (`~/.grok/bin/grok`, `~/.local/bin/grok`, or `PATH`; override with `GROK_BIN` in the bridge's server environment — `install.sh` pins the detected path) and `grok models` succeeds (run with `XAI_API_KEY` unset). Install with `curl -fsSL https://x.ai/cli/install.sh | bash` or `npm install -g @xai-official/grok`, then authenticate with `grok login` (or `grok login --device-auth` on headless machines); `grok logout` clears the session. Hot-reloaded knobs: `GROK_OAUTH_ENABLED=false` to opt out, `GROK_OAUTH_MODEL` (e.g. `grok-4.6`; otherwise the CLI default applies), `GROK_OAUTH_MODEL_EFFORT` / `GROK_OAUTH_EFFORT` (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`), and `GROK_OAUTH_ROLE`. The bridge strips `XAI_API_KEY` / `GROK_API_KEY` from every `grok-oauth` subprocess so it always uses `~/.grok/auth.json`, and the `grok` alias still points at the `xai` API-key provider — so **`grok-oauth` (subscription OAuth) and `xai` (`XAI_API_KEY` pay-as-you-go) can be configured and used side by side**.
- **`cursor-oauth`** (aliases `cursor`, `cursor-agent`, `cursor-cli`; worker `@cursor-oauth-worker`) uses your **Cursor subscription** through the official `cursor-agent` (`agent`) CLI — exposing multiple frontier model families (Claude, GPT, Grok, Kimi, GLM, DeepSeek, etc.) under one subscription with no separate API keys. Enabled automatically whenever `cursor-agent` (or `agent`) is found (`~/.local/bin`, `~/.cursor/bin`, or `PATH`; override with `CURSOR_BIN` / `CURSOR_AGENT_BIN` — `install.sh` pins the detected path) and `cursor-agent status` confirms login (with `CURSOR_API_KEY` / `GROK_BUILD_API_KEY` stripped). `coding_bridge_status` also discovers `available_models` from `cursor-agent models`, so a single Cursor subscription can route different model families to parallel workers and cross-model `@verifier` reviews via per-call `"model"` overrides (effort is encoded in the model slug, e.g. `claude-opus-4-8[effort=high]` or `gpt-6.2-sol-high`). Hot-reloaded knobs: `CURSOR_OAUTH_ENABLED=false`, `CURSOR_OAUTH_MODEL` (or `CURSOR_AGENT_MODEL`), and `CURSOR_OAUTH_ROLE`.
- **`devin-oauth`** (aliases `devin`, `devin-cli`; worker `@devin-oauth-worker`) uses your **Devin subscription** through Cognition's official local `devin` CLI — no API key. Enabled automatically whenever the `devin` binary is found (`~/.local/bin/devin`, `PATH`, or the `DEVIN_BIN` override — `install.sh` / `install.ps1` pin the detected path) and `devin auth status` reports `Logged in`; authenticate with `devin auth login` (or start `devin` interactively once), and `devin auth logout` clears the session. `coding_bridge_status` also surfaces the account email/tier/plan and `available_models` (model families from `devin models`, e.g. `swe-2.1`, `swe-2`, `claude-opus-5.5`). Hot-reloaded knobs in `~/.config/coding-bridge.env`: `DEVIN_OAUTH_ENABLED=false` to opt out, `DEVIN_OAUTH_MODEL` (a family or variant slug from `devin models`, e.g. `swe-2-1-high`; empty = CLI default), `DEVIN_OAUTH_ROLE`, and the explicit opt-in `DEVIN_OAUTH_RESPECT_WORKSPACE_TRUST=false`. Reasoning effort is encoded in the model variant slug (like Cursor), so the generic `effort` parameter is ignored with an `effort_note`; `ephemeral` sessions are unsupported.
- **Regional accounts** — Z.ai/Zhipu, MiniMax, Moonshot/Kimi, and Alibaba/Qwen issue separate keys for Global vs Mainland China platforms. Match `*_BASE_URL` to the platform where the key was issued; mixing them returns `401`.
- **`openrouter`** uses `bearer` mode (`Authorization: Bearer`, `ANTHROPIC_API_KEY=""`). Pass any OpenRouter slug via `OPENROUTER_MODEL`, e.g. `x-ai/grok-4.7`, `deepseek/deepseek-v4.1-flash`. Do **not** append `/v1` to `https://openrouter.ai/api`.
- Every API `*_BASE_URL` must speak the Anthropic Messages API (`POST <BASE_URL>/v1/messages`) — never an OpenAI `/v1` chat endpoint.
- See [`coding-bridge.env.example`](coding-bridge.env.example) for the full commented template.

</details>

<details>
<summary><strong>Add Any Custom <code>&lt;PREFIX&gt;_*</code> Provider (Zero Code Changes)</strong></summary>

<br>

Append an uppercase prefix block to `~/.config/coding-bridge.env`. It is picked up on the next tool call — **no restart, no code changes** — and becomes an `@<prefix>-worker` bee:

```dotenv
CORP_GW_BASE_URL=https://llm-gateway.internal.example.com/anthropic
CORP_GW_API_KEY=sk-your-key
CORP_GW_MODEL=my-internal-coder
CORP_GW_MODEL_EFFORT=high
CORP_GW_AUTH_MODE=api_key
CORP_GW_ROLE=Internal codebase auditing and compliance verification
```

| Suffix | Required | Description |
| :--- | :---: | :--- |
| `<PREFIX>_BASE_URL` | Yes | Anthropic-compatible base URL (the server appends `/v1/messages`). |
| `<PREFIX>_API_KEY` | Yes | Sent via `x-api-key` (`api_key`) or `Authorization: Bearer` (`bearer`). |
| `<PREFIX>_MODEL` | Yes | Model id mapped to every internal Claude Code model slot. |
| `<PREFIX>_MODEL_EFFORT` | No | `low`, `medium`, `high`, `xhigh`, `max` (also accepts `<PREFIX>_EFFORT`). Per-call `effort` wins. |
| `<PREFIX>_AUTH_MODE` | No | `api_key` (default, `claude --bare` + `x-api-key`) or `bearer`. |
| `<PREFIX>_ROLE` | No | Specialty hint that guides automatic coordinator routing. |

**First-run cached `/v1/messages` probe.** On startup, `/all-in-1-swarm` calls `coding_bridge_status(verify_new: true)`:

1. New or expired API entries receive a 16-token `POST <BASE_URL>/v1/messages` probe. The cache key includes provider, authentication mode, endpoint, model, credential and CLI version.
2. A provider joins `ready_providers` only if it returns an HTTP `2xx` success status with a valid Anthropic Messages body (`type: "message"` or a `content` array). OpenAI-style `choices` payloads, `401`s, and bad model ids fail loudly with actionable diagnostics.
3. Verified fingerprints are cached in `~/.gemini/antigravity/plugin_data/coding-bridge/probe-cache.json` (`0600`), with a 12-hour lifetime for successful probes and 20 seconds for failures. Pass `force_verify: true` to re-test.

</details>

<details>
<summary><strong>Architecture, Dual-Mode MCP + CLI Execution &amp; Security</strong></summary>

<br>

```text
User: /all-in-1-swarm <task>
  │
  ▼
Antigravity Native Swarm Coordinator (your main model)
  ├── Shared Message Board + Overview UI + @monitor stall recovery
  │
  ├── @codex-worker / @codex-assets      [Shell worker | workspace: "share"]
  │     └── codex-bridge  (Node.js stdlib, 0 npm deps)
  │           └── Local Codex CLI: exec / resume / review / built-in image_gen
  │                 └── Official ChatGPT OAuth (`codex login`)
  │
  ├── @grok-oauth-worker   [Shell worker | workspace: "share"]
  │     └── coding-bridge  (Node.js stdlib, 0 npm deps)
  │           └── Local official `grok` (grok-build) CLI subprocess: `grok -p <prompt> --output-format json --cwd <PATH>`
  │                 └── Official xAI/SuperGrok OAuth (`grok login` → `~/.grok/auth.json`; API keys stripped from env)
  │
  ├── @cursor-oauth-worker   [Shell worker | workspace: "share"]
  │     └── coding-bridge  (Node.js stdlib, 0 npm deps)
  │           └── Local official `cursor-agent` (`agent`) CLI subprocess: `cursor-agent -p --output-format json --workspace <PATH> --trust` (prompt via stdin)
  │                 └── Official Cursor OAuth (`cursor-agent login`; `CURSOR_API_KEY`/`GROK_BUILD_API_KEY` stripped; multi-model per-call `--model` routing)
  │
  ├── @devin-oauth-worker   [Shell worker | workspace: "share"]
  │     └── coding-bridge  (Node.js stdlib, 0 npm deps)
  │           └── Local official `devin` CLI subprocess: `devin -p --prompt-file <TMPFILE> --permission-mode <MODE> --export <TMPFILE>` (cwd = target dir)
  │                 └── Official Devin OAuth (`devin auth login`; `DEVIN_API_KEY`/`DEVIN_ORG_ID` etc. stripped; per-call `--model` routing)
  │
  ├── @glm-worker / @minimax-worker / @<custom>-worker   [Shell worker | workspace: "share"]
  │     └── coding-bridge  (Node.js stdlib, 0 npm deps)
  │           └── Isolated `claude -p` subprocess (per-process env injection)
  │                 └── Any Anthropic Messages API endpoint (`POST <BASE_URL>/v1/messages`)
  │
  ├── @web-researcher   [Native Antigravity | workspace: "inherit"]
  │     └── Native Google Search + browser → findings posted to board (`#seq`)
  │
  └── @verifier   [Cross-model read-only diff audit + real test suite]
```

**Capability routing defaults**

| Capability | Default engine | Why |
| :--- | :--- | :--- |
| **Web search & live docs** | Antigravity native `@web-researcher` | Best search quality; findings shared once over the board. `coding-bridge` disables `WebSearch`/`WebFetch` for Claude-backed providers and passes `--disable-web-search` to the `grok` CLI by default so external bees stay focused on local code. |
| **Raster image generation / editing** | Codex `codex_generate_image` | Native `image_gen` over ChatGPT OAuth — no `OPENAI_API_KEY`, real alpha, up to 4K, iterative edits via `thread_id`. |
| **Parallel coding, long context, cross-review** | Codex + Grok OAuth + Cursor OAuth + Devin OAuth + GLM + MiniMax + custom `<PREFIX>_*` | Isolated `workspace: "share"` editing plus cross-model `@verifier` auditing. |

**Dual-mode MCP + CLI.** Antigravity blocks MCP server access inside child Swarm worker sessions. Both bridges therefore run identically as **stdio MCP servers** (regular chats and the Coordinator) *and* as **local CLI binaries** — `~/.local/bin/codex-bridge` and `~/.local/bin/coding-bridge`, installed by `install.sh`. Every worker drives external models independently at true parallelism, and no MCP permission error ever surfaces to you.

**`claude --bare -p` isolation.** Only `api_key` providers run under `--bare`, which ignores your OS keychain, Claude OAuth session, global hooks, plugins, LSP, auto-memory, and `CLAUDE.md`. Per-child env injection sets `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_{HAIKU,SONNET,OPUS}_MODEL`, `CLAUDE_CODE_SUBAGENT_MODEL`, and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, while deleting `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, and Bedrock/Vertex/Foundry flags. Bearer mode sets `ANTHROPIC_AUTH_TOKEN` and an empty `ANTHROPIC_API_KEY`. Bearer and Claude OAuth omit `--bare` and use strict MCP configuration and empty `--setting-sources`. Use an OS sandbox for untrusted code.

API dispatch requires a fresh successful check. Use `coding-bridge status --args '{"verify_new":true}'` to authorize API probes. CLI status skips new API probes unless `verify_new` or `force_verify` is explicitly true. Include `state:"READY"` on every v3 arm and reviewer at each preflight. Preserve unsigned v3 snapshots for inspection and start a new run to continue work.

Pipe `{"verify_new":false}` to `coding-bridge status` to skip new API probes. Use `--stdin` for delayed input. The doctor command defaults to offline checks. Only workspace reviews include non-ignored untracked file contents. Complete reviews split at file boundaries into up to 16 parts of 80,000 bytes each. Review the entire change locally if coverage is incomplete.

**`grok -p` isolation (`grok-oauth`).** `coding-bridge` runs the official `grok` (`grok-build`) CLI directly as a local subprocess — zero third-party OAuth proxies — as `grok -p <prompt> --output-format json --cwd <PATH> [-m <MODEL>] [--reasoning-effort <LEVEL>]`, and resumes sessions with `-r <sessionId>`. The bridge deletes `XAI_API_KEY` and `GROK_API_KEY` from the subprocess environment, so authentication always comes from the CLI's own `~/.grok/auth.json` (`grok login`) and never falls back to API-key billing. `--disable-web-search` is passed by default in every mode (web search stays on native Antigravity). For `readonly` and `review`, `grok` additionally runs with `--sandbox read-only --permission-mode plan --tools "read_file,grep,list_dir" --disable-web-search` — OS-level Seatbelt/Landlock read-only filesystem confinement plus a network block and a read/search/list tool allowlist — and because terminal access is off in that mode, the bridge supplies the requested git diff inline for reviews (untracked files are included for workspace reviews).

**`cursor-agent -p` isolation (`cursor-oauth`).** `coding-bridge` runs the official `cursor-agent` (`agent`) CLI directly as a local subprocess as `cursor-agent -p --output-format json --workspace <PATH> --trust [--model <SLUG>] [--resume <SESSION_ID>]`, piping prompts via `stdin` (so large prompts and diffs never hit OS `argv` length limits). The bridge deletes `CURSOR_API_KEY` and `GROK_BUILD_API_KEY` from the subprocess environment so authentication always uses the local Cursor subscription OAuth (`cursor-agent login`). Passing `--trust` avoids `Workspace Trust Required` failures in fresh `workspace: "share"` Swarm copies. For `readonly` and `review`, `cursor-agent` runs with `--trust --mode plan` (no `--force`) with the requested git diff supplied inline; for `accept-edits` it runs with `--trust --force --sandbox enabled`; for `edit` it runs with `--trust --force`.

**`devin -p` isolation (`devin-oauth`).** `coding-bridge` runs the official `devin` CLI directly as a local subprocess with cwd set to the target directory: `devin -p --prompt-file <TMPFILE> --permission-mode <MODE> --export <TMPFILE> [--model <M>] [--resume <SESSION_ID>]`. The prompt goes into a `0600` temp file (removed afterwards) so large prompts and diffs never hit OS `argv` length limits; stdout is the final message, while `session_id` (human-readable ids like `sable-beauty`) and token usage come from the exported ATIF JSON, and `coding_agent_reply` resumes via `--resume`. The bridge deletes `DEVIN_API_KEY`, `DEVIN_ORG_ID`, `DEVIN_PERMISSION_MODE`, `WINDSURF_API_KEY`, and `CODEIUM_API_KEY` from the subprocess environment so authentication always comes from the CLI's own `devin auth login` credentials (`~/.local/share/devin/credentials.toml`) and never falls back to API/org-token billing. `edit` maps to `--permission-mode dangerous` (auto-approves all tools — use only in isolated `workspace: "share"` copies), `accept-edits` to `accept-edits`, and `readonly` and `review` to `normal` — in non-interactive `-p` mode any tool call needing confirmation (writes, shell, web) is auto-rejected while reads are allowed; for reviews the bridge supplies the requested git diff inline (untracked files are included for workspace reviews). Devin has no web-search-disable flag, so non-readonly runs get an explicit "do not use web search/fetch" instruction unless `allow_web_search: true` (web search stays on native Antigravity). `devin -p` refuses directories you have not trusted (e.g. fresh swarm worktrees): trust the directory once by running `devin` interactively there, or explicitly opt in with `DEVIN_OAUTH_RESPECT_WORKSPACE_TRUST=false` (passes `--respect-workspace-trust false`; unset by default, which keeps the CLI's workspace-trust protection). `accept-edits` auto-approves file write/edit tool calls but still rejects shell commands in non-interactive mode, so workers that must run builds or tests should use `edit` inside their isolated `workspace: "share"` copy.

**Permission modes mapped to swarm roles**

| `mode` | Claude CLI flags (API & `claude-oauth`) | Grok CLI flags (`grok-oauth`) | Cursor CLI flags (`cursor-oauth`) | Devin CLI flags (`devin-oauth`) | Intended role |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `"edit"` | `--permission-mode bypassPermissions --allow-dangerously-skip-permissions` | `--always-approve` | `--trust --force` | `--permission-mode dangerous` | Coding workers inside isolated `workspace: "share"` copies |
| `"accept-edits"` | `--permission-mode acceptEdits --permission-prompts none` | `--permission-mode acceptEdits` | `--trust --force --sandbox enabled` | `--permission-mode accept-edits` | Edit-focused / sandboxed workers |
| `"readonly"` *(default)* | `--permission-mode dontAsk --allowedTools Read Grep Glob "Bash(git status*)" "Bash(git diff*)" "Bash(git show*)" "Bash(git log*)" --disallowedTools Edit Write NotebookEdit` | `--sandbox read-only --permission-mode plan --tools "read_file,grep,list_dir" --disable-web-search` | `--trust --mode plan` | `--permission-mode normal` | Read-only investigators and `@verifier` |

**Security.** No token scraping and no third-party OAuth reverse proxies: `codex-bridge` shells out to the official local Codex CLI, `claude-oauth` to the official `claude login` session, `grok-oauth` to the official `grok` (`grok-build`) CLI with its built-in `grok login` OAuth, `cursor-oauth` to the official `cursor-agent` (`agent`) CLI with its built-in `cursor-agent login` OAuth, and `devin-oauth` to the official `devin` CLI with its built-in `devin auth login` OAuth. `grok-oauth` strips `XAI_API_KEY` / `GROK_API_KEY`, `cursor-oauth` strips `CURSOR_API_KEY` / `GROK_BUILD_API_KEY`, and `devin-oauth` strips `DEVIN_API_KEY` / `DEVIN_ORG_ID` / `DEVIN_PERMISSION_MODE` / `WINDSURF_API_KEY` / `CODEIUM_API_KEY`. Credentials live only in `~/.config/coding-bridge.env` (`0600`), in per-subprocess env vars, and in the official CLIs' own auth stores (`~/.codex/`, `~/.claude/`, `~/.grok/`, Cursor CLI auth store, Devin CLI auth store). Read the threat model and reporting policy in [SECURITY.md](SECURITY.md).

</details>

<details>
<summary><strong>📱 Feishu Mobile Control (<code>lark-cli</code> Bridge &amp; Live Worker Board Cards)</strong></summary>

<br>

Submit, iterate on, and monitor `all-in-1-swarm` tasks directly from **Feishu on mobile** via the official local `lark-cli` — zero webhooks, zero public servers, zero npm dependencies.

**One-step guided setup (no manual `.env` editing)**

```bash
./setup_feishu.sh
# or anywhere after ./install.sh:
all-in-1-swarm-feishu setup
```

The interactive wizard walks you through everything automatically:

1. Checks your Feishu/Lark bot (`lark-cli whoami` / `lark-cli auth status`); if none is configured, launches `lark-cli config init --new` (QR code bot creation) and auto-detects the bot's `open_id`.
2. If your user identity isn't logged in yet, launches QR-code OAuth (`lark-cli auth login --domain contact,im`).
3. Automatically fetches your `open_id` via `lark-cli contact +get-user --as user`.
4. Prompts for your default workspace (`FEISHU_DEFAULT_CWD`), allowed workspace roots, optional group chats, and worker card verbosity, writes `~/.config/feishu-bridge.env` safely at `0600`, runs `all-in-1-swarm-feishu doctor`, and offers to start listening immediately.

```bash
all-in-1-swarm-feishu doctor   # re-verify config + lark-cli bot readiness
all-in-1-swarm-feishu start    # listen for Feishu IM events & stream Swarm cards
```

**Mobile commands** *(supports full-width `／` and Chinese aliases)*

| Command | Chinese Alias | What it does |
| :--- | :--- | :--- |
| `/new [--cwd <path>] [task]` | `/新任务` | Start a fresh `/all-in-1-swarm` session (bare `/new` arms the next message for 10 min) |
| `/all-in-1-swarm-evolve <goal>` or `/all-in-1-swarm-optimize <goal>` | — | Start a scored search with batched interview, live per-round score cards, and Best Pick summary (`status`, `resume`, `stop`, `apply` auto-track active run; `--run ID` optional). |
| `/resume [N \| id-prefix]` | `/继续` | Show a numbered mobile Session Picker Card (sorted by newest `.db` mtime + Swarm metadata) or switch sessions |
| `/sessions` | `/会话` | List recent resumable sessions |
| `/status` | `/状态` | Show active session, queue state, and live Swarm worker roster |
| `/board [N]` | `/看板` | Show the latest `N` posts from `board.jsonl` |
| `/stop` | `/停止` | Abort the active turn's process group & clear queue (conversation stays resumable) |
| `/cancel` | `/取消` | Drop a queued follow-up without stopping the running turn |
| `/cwd [path]` | `/目录` | Show or change workspace (only within `FEISHU_ALLOWED_WORKSPACES` when configured) |
| *Plain text* | — | Continue & refine requirements on the active session (queues depth-1 if busy) |

**Live Swarm Cards**

Start Evolve and Optimize interviews by direct message. These detailed cards are for direct messages. Group updates show progress and scores. They withhold workspace names, task text, worker posts, approval details, final responses and overflow messages. File paths appear only when someone requests an apply preview.

- **Live Dashboard Card** — patched in place (coalesced throttle + hash-skip + 24 KB UTF-8 envelope cap) showing goal, status color, elapsed time, worker roster, and latest board snippet.
- **Per-Worker Board Cards** — color-coded by provider/role (`codex`, `claude`, `grok`, `glm`, `minimax`, `verifier`, etc.) and threaded under your task message (`FEISHU_STREAM_BRIEFS=compact` streams `[done]`, approvals, `@verifier`, blockers, errors & questions while keeping routine briefs on the dashboard).
- **Final Completion / Error Card** — coordinator summary, duration, token usage, short session ID, and automatic follow-up markdown message if output overflows the card budget.
- **Headless approval alerts** — `agy --print` uses policy-based headless approvals and cannot be approved interactively from Antigravity UI mid-turn; if a turn pauses or denies a permission/question (`ask_permission` / `ask_question`), the bridge surfaces an orange `ACTION NEEDED` alert card so you can adjust your approval policy, continue in Antigravity, or send `/stop`.

</details>

<details>
<summary><strong>Manual Clone Install, Verification &amp; Troubleshooting</strong></summary>

<br>

**Prerequisites**

1. **Google Antigravity** (app or `agy` CLI with `/swarm` support)
2. **Node.js `>= 20`** — `node --version`
3. **OpenAI Codex CLI** — `npm install -g @openai/codex && codex --version`
4. **Claude Code CLI** — `npm install -g @anthropic-ai/claude-code && claude --version`
5. **xAI Grok CLI** *(optional — powers `grok-oauth`)* — `curl -fsSL https://x.ai/cli/install.sh | bash` (installs to `~/.grok/bin/grok` and symlinks `~/.local/bin/grok`) or `npm install -g @xai-official/grok`, then `grok login` (browser OAuth) or `grok login --device-auth` (headless/device code). Confirm with `grok models` — it must list models without any `XAI_API_KEY` set.
6. **Cursor Agent CLI** *(optional — powers `cursor-oauth`)* — `curl https://cursor.com/install -fsS | bash` (installs `cursor-agent` / `agent` to `~/.local/bin`), then `cursor-agent login`. Confirm with `cursor-agent status` and `cursor-agent models`.
7. **Devin CLI** *(optional — powers `devin-oauth`)* — install Cognition's official Devin CLI so `devin` is on your `PATH` (e.g. `~/.local/bin/devin`), then `devin auth login` (or start `devin` interactively once). Confirm with `devin auth status` (must report `Logged in`) and `devin models`.

> Both bridges are independent. Codex CLI alone powers `codex-bridge`; Claude Code CLI plus Anthropic-compatible keys — and/or the official `grok`, `cursor-agent`, or `devin` CLI with OAuth login — power `coding-bridge`. `/all-in-1-swarm` degrades gracefully when a backend is unconfigured.

**Clone & install**

```bash
git clone https://github.com/MaxInGaussian/all-in-1-swarm.git
cd all-in-1-swarm
./install.sh
```

`install.sh` copies both plugins into `~/.gemini/config/plugins/`, pins absolute `node` / `codex` / `claude` paths (plus `GROK_BIN` / `CURSOR_BIN` / `DEVIN_BIN` when detected) into the installed `mcp_config.json`, writes the `~/.local/bin` CLI shims, installs `evolve-engine` in `~/.gemini/config/`, symlinks the three Swarm skills into `~/.gemini/config/skills/`, seeds `~/.config/coding-bridge.env` at `0600` without overwriting existing keys, and validates with `agy plugin validate --strict` when `agy` is present.

Upgrades validate staged runtimes and launchers before swapping them into place. Previous versions are retained with a `.previous-` suffix. Preserve legacy workspaces for in-flight tickets. Run `all-in-1-swarm refresh-binaries` to update MCP configuration and launchers together, then `all-in-1-swarm doctor` to verify them.

Engine `status --brief` and `status --compact` are equivalent. Reports attribute spending in the contract currency to `byProvider` and `byBillingPool`. The optional `billingPool` groups costs for reporting and defaults to the provider. The engine enforces global and per-dispatch budgets. Pools have no independent quotas.

**Manual copy / symlink**

```bash
mkdir -p ~/.gemini/config/plugins ~/.gemini/config/skills ~/.gemini/config/evolve-engine ~/.config ~/.local/bin
cp -R plugins/codex-bridge   ~/.gemini/config/plugins/codex-bridge
cp -R plugins/coding-bridge  ~/.gemini/config/plugins/coding-bridge
cp -R evolve-engine/. ~/.gemini/config/evolve-engine/
chmod +x ~/.gemini/config/plugins/codex-bridge/scripts/codex-mcp-server.mjs
chmod +x ~/.gemini/config/plugins/coding-bridge/scripts/coding-mcp-server.mjs
chmod +x ~/.gemini/config/evolve-engine/bin/all-in-1-swarm-evolve.mjs
ln -sfn ~/.gemini/config/evolve-engine/bin/all-in-1-swarm-evolve.mjs ~/.local/bin/all-in-1-swarm-evolve
ln -sfn "$(pwd)/skills/all-in-1-swarm" ~/.gemini/config/skills/all-in-1-swarm
ln -sfn "$(pwd)/skills/all-in-1-swarm-evolve" ~/.gemini/config/skills/all-in-1-swarm-evolve
ln -sfn "$(pwd)/skills/all-in-1-swarm-optimize" ~/.gemini/config/skills/all-in-1-swarm-optimize
if [ ! -e ~/.config/coding-bridge.env ] && [ ! -L ~/.config/coding-bridge.env ]
then
  (umask 077; set -C; cat coding-bridge.env.example > ~/.config/coding-bridge.env)
fi
```

*On macOS GUI apps where `/opt/homebrew/bin` is off the default launchd `PATH`, replace `"command": "node"` with your `which node` path in each installed `mcp_config.json`.*

**Verification**

```bash
# Strict plugin validation
agy plugin validate --strict ~/.gemini/config/plugins/codex-bridge
agy plugin validate --strict ~/.gemini/config/plugins/coding-bridge

# Direct stdio JSON-RPC smoke test
printf '%s\n%s\n%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"coding_bridge_status","arguments":{"verify_new":true}}}' \
  | node ~/.gemini/config/plugins/coding-bridge/scripts/coding-mcp-server.mjs
```

Then, in a new Antigravity chat:

```text
Call codex_status and coding_bridge_status(verify_new=true) and summarize all ready models, effort defaults, and worker names.
```

**Troubleshooting**

- **Keep secrets safe** — never commit `~/.config/coding-bridge.env`; keep it `0600`.
- **Rate limits** — keep concurrency at 2–4 workers per external provider.
- **Stale tool schemas** — restart the MCP server (**Customizations → Installed → MCP Servers → Restart**) or toggle the plugin off/on to refresh `tools/list`.
- **Probe returns HTTP 200 but fails** — you likely pasted an OpenAI-compatible URL (`.../v1`). Use the provider's Anthropic Messages endpoint (`.../anthropic`), then re-run `coding_bridge_status(verify_new: true)`.
- **`401` on a CN/Global provider** — regional keys and endpoints must match.
- **`grok-oauth` missing from `ready_providers`** — run `grok models` with `XAI_API_KEY` unset. If it prints `You are not authenticated.`, run `grok login` (or `grok login --device-auth`). If the CLI is installed somewhere non-standard, set `GROK_BIN=/abs/path/to/grok` in the bridge's server environment or re-run `./install.sh` so the detected path gets pinned. `GROK_OAUTH_ENABLED=false` disables the provider entirely.
- **`cursor-oauth` missing from `ready_providers`** — run `cursor-agent status` (or `agent status`) with `CURSOR_API_KEY` unset. If not logged in, run `cursor-agent login`. If installed in a non-standard location, set `CURSOR_BIN=/abs/path/to/cursor-agent` in the bridge server environment or re-run `./install.sh`. `CURSOR_OAUTH_ENABLED=false` disables the provider entirely.
- **`devin-oauth` missing from `ready_providers`** — run `devin auth status` with `DEVIN_API_KEY` unset. If not logged in, run `devin auth login`. If installed in a non-standard location, set `DEVIN_BIN=/abs/path/to/devin` in the bridge server environment or re-run `./install.sh`. `DEVIN_OAUTH_ENABLED=false` disables the provider entirely.
- **`devin-oauth` fails with "untrusted workspace"** — `devin -p` refuses directories you haven't trusted (e.g. fresh swarm worktrees). Trust the directory once by running `devin` interactively there, or explicitly opt in with `DEVIN_OAUTH_RESPECT_WORKSPACE_TRUST=false` in `~/.config/coding-bridge.env`.
- **Grok billing surprise** — `grok-oauth` is the subscription path (`~/.grok/auth.json`); the bridge strips `XAI_API_KEY`/`GROK_API_KEY` from its subprocesses. If you want pay-as-you-go API billing instead, that is the separate `xai` provider.
- **macOS GUI `ENOENT` for `node` / `codex` / `claude` / `grok` / `cursor-agent` / `devin`** — re-run `./install.sh` from your normal shell so absolute binary paths get pinned.
- **Image tasks landing on the wrong bee** — say so explicitly: `codex generate the hero image`.

**Uninstall (macOS / Linux)**

```bash
rm -rf ~/.gemini/config/plugins/codex-bridge ~/.gemini/config/plugins/coding-bridge ~/.gemini/config/feishu-bridge
rm -rf ~/.gemini/config/evolve-engine
rm -f  ~/.gemini/config/skills/{all-in-1-swarm,all-in-1-swarm-evolve,all-in-1-swarm-optimize}
rm -f  ~/.local/bin/{codex-bridge,coding-bridge,all-in-1-swarm-feishu,all-in-1-swarm-evolve,all-in-1-swarm}
# optional: rm -f ~/.config/coding-bridge.env ~/.config/feishu-bridge.env
# optional: rm -rf ~/.gemini/antigravity/plugin_data/coding-bridge ~/.local/share/all-in-1-swarm/state/feishu
# Optionally remove saved evolution runs and worker workspaces.
# rm -rf ~/.local/share/all-in-1-swarm/state/evolve ~/.local/share/all-in-1-swarm/state/evolve.workspaces
```

**Uninstall (Windows PowerShell)**

```powershell
Remove-Item -Recurse -Force "$env:USERPROFILE\.gemini\config\plugins\codex-bridge", "$env:USERPROFILE\.gemini\config\plugins\coding-bridge", "$env:USERPROFILE\.gemini\config\feishu-bridge", "$env:USERPROFILE\.gemini\config\evolve-engine" -ErrorAction SilentlyContinue
foreach ($s in @('all-in-1-swarm', 'all-in-1-swarm-evolve', 'all-in-1-swarm-optimize')) {
  $p = "$env:USERPROFILE\.gemini\config\skills\$s"
  if (Test-Path $p) { [System.IO.Directory]::Delete($p) }
}
Remove-Item -Force "$env:USERPROFILE\.local\bin\codex-bridge.cmd", "$env:USERPROFILE\.local\bin\coding-bridge.cmd", "$env:USERPROFILE\.local\bin\all-in-1-swarm-feishu.cmd", "$env:USERPROFILE\.local\bin\all-in-1-swarm-evolve.cmd", "$env:USERPROFILE\.local\bin\all-in-1-swarm.cmd" -ErrorAction SilentlyContinue
```

</details>

<details>
<summary><strong>Repository Layout &amp; Developer Guide</strong></summary>

<br>

```text
all-in-1-swarm/
├── README.md                                        # English docs
├── README.zh-CN.md                                  # 简体中文文档
├── SECURITY.md                                      # Threat model & disclosure policy
├── CONTRIBUTING.md                                  # Contribution & validation guide
├── LICENSE                                          # MIT
├── install.sh                                       # Portable macOS/Linux installer
├── install.ps1                                      # Native Windows PowerShell installer
├── coding-bridge.env.example                        # Built-in + custom <PREFIX>_* template
├── feishu-bridge.env.example                        # Feishu mobile IM bridge config template
├── feishu-bridge/                                   # Zero-dep Feishu (lark-cli) mobile IM bridge
│   ├── bin/all-in-1-swarm-feishu.mjs                # CLI entrypoint (start / status / doctor)
│   ├── lib/                                         # Config, commands, state, agy, watcher, cards, lark, bridge
│   └── test/                                        # node --test unit & mock E2E test suite
├── evolve-engine/                                   # Scored search, replay verification, and release
│   ├── bin/all-in-1-swarm-evolve.mjs                # CLI for evolve and optimize
│   ├── lib/                                         # Engine implementation
│   └── test/                                        # Engine tests
├── assets/
│   ├── demo-swarm.svg                               # Split-screen animated demo
│   ├── banner.png                                   # Q-style swarm banner
│   └── social-preview.png                           # Open Graph card
├── .github/
│   ├── workflows/validate.yml                       # CI: plugin + env validation
│   ├── ISSUE_TEMPLATE/                              # Bug / feature / provider templates
│   └── PULL_REQUEST_TEMPLATE.md
├── skills/
│   ├── all-in-1-swarm/
│   │   ├── SKILL.md                                 # Drop-in /all-in-1-swarm coordinator skill
│   │   └── references/routing-and-briefs.md         # Copy-ready worker briefs & heuristics
│   ├── all-in-1-swarm-evolve/                        # Scored evolution coordinator and references
│   └── all-in-1-swarm-optimize/                      # Focused optimization skill
└── plugins/
    ├── codex-bridge/                                # OpenAI Codex OAuth MCP + CLI plugin
    │   ├── plugin.json
    │   ├── mcp_config.json
    │   ├── assets/logo.svg
    │   ├── scripts/codex-mcp-server.mjs             # 0-npm-dep stdio MCP + CLI server
    │   └── skills/codex-swarm/SKILL.md
    └── coding-bridge/                               # Anthropic-compatible multi-model plugin
        ├── plugin.json
        ├── mcp_config.json
        ├── assets/logo.svg
        ├── scripts/coding-mcp-server.mjs            # 0-npm-dep stdio MCP + CLI server
        └── skills/coding-swarm/SKILL.md
```

**Plugin layout notes.** `mcp_config.json` registers a stdio MCP server namespaced as `<plugin-name>_<server-key>`. Supported variables: `${PLUGIN_ROOT}` (absolute plugin dir) and `${PLUGIN_DATA}` (`~/.gemini/antigravity/plugin_data/<plugin-name>`, ideal for `probe-cache.json`). Both bridges give MCP workers 6 hours by default. Set `timeout_seconds` up to 86400 for a 24-hour run. The host allows 90000 seconds (25 hours) for preflight, execution, and cleanup. CLI workers default to unlimited (`timeout_seconds: 0`). Claude Code API requests default to at least 24 hours and accept an `API_TIMEOUT_MS` override in `coding-bridge.env`.

**Zero-dependency stdio MCP pattern.** Newline-delimited JSON-RPC 2.0 on `stdin`/`stdout`; all diagnostics to `stderr`. Implement `initialize` (echo the client's `protocolVersion`), `ping`, `tools/list`, `tools/call`; never reply to notifications (messages without `id`). Track in-flight async calls and exit on `rl.on("close")` only when idle. Guard every spawned CLI with `SIGTERM` → 30 s grace → `SIGKILL`.

**Build your own bridge.** Mirror `plugins/coding-bridge/`: a manifest, an `mcp_config.json`, a 128×128 `logo.svg` legible on light and dark themes, an executable (`0755`) single-file ESM server, and a progressive-disclosure `SKILL.md`. Then validate with `agy plugin validate --strict` and the stdio smoke test above.

</details>

## Contributing

Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines, local validation steps, and the plugin blueprint.

## Security

Report vulnerabilities privately and review the threat model in [SECURITY.md](SECURITY.md). Credentials never leave your machine except to the provider endpoints you configure.

## Community & Acknowledgements

- [LINUX DO](https://linux.do/) — Thanks to the LINUX DO developer community for the open-source spirit, technical discussions, and feedback.

## License

[MIT](LICENSE) © MaxInGaussian
