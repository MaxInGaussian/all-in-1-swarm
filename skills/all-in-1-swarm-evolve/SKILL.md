---
name: all-in-1-swarm-evolve
description: >-
  Run a scored, budgeted Swarm search over a frozen artifact baseline. Use
  /all-in-1-swarm-evolve to explore improvements or to inspect, resume, stop,
  or apply an existing evolution run.
---

# `/all-in-1-swarm-evolve`

Coordinate candidate generation and independent review with native Swarm and the `all-in-1-swarm-evolve` Node CLI. The CLI owns ticket selection, evidence, budgets, verifier gates, and release state. New runs use `config.mode: "evolve"` unless the optimizer skill supplies `"optimize"`.

## Route the request

| Intent | Action |
| --- | --- |
| Goal or task text | Read [the interview protocol](references/interview-protocol.md), then initialize a new run after the gate passes. |
| `status [--run ID]` | Show the current phase, budget, pending evidence, and finalist. Use `log` for step-by-step GEPA score progression and `report` for full lineage and receipts. |
| `log [--run ID] [--tail N]` | Show the GEPA-style per-step score trajectory (`progress.log` / `run_log.jsonl`): baseline, subsample/reflection before->after, full valset per-objective deltas, verifier votes, and Pareto front updates. |
| `resume [--run ID]` | Read status, refresh provider readiness, and continue the pending engine step. A deadlock requires the user's clarification of the disputed rules. |
| `stop [--run ID]` | Call engine `stop` and stop outstanding worker work for the run. Report its durable phase. |
| `apply [--run ID]` | Show the exact `RELEASE_READY` bundle and confirm the user's apply intent before invoking the engine. |

Use the selected repository and preserve its `--state-dir` and `--run` across turns. If the CLI returns `AMBIGUOUS_RUN`, use its candidate IDs to resolve the run before mutating state.

In Feishu, `feishu-bridge` automatically tracks the active run ID per chat/session, streams live Baseline, Per-Round Score Progression, Alert, and Final Summary & Best Pick cards, and carries your active run across plain-text interview replies. You may omit `--run ID` on `status`, `resume`, `stop`, and `apply` when an active run is tracked in that chat (or pass `--run ID` explicitly to target a specific run). If the Feishu bridge supplies a pre-reserved `--run ID` in the prompt directive, pass that exact `--run ID` to `all-in-1-swarm-evolve init`. To pause a run during an active turn, send standalone `/stop` first to abort that turn, then send `/all-in-1-swarm-evolve stop [--run ID]` (or the optimize equivalent) to pause the durable engine run.

## Shared Swarm rules

Follow the [`/all-in-1-swarm` skill](../all-in-1-swarm/SKILL.md) for routing and Swarm setup. Use the [shared routing reference](../all-in-1-swarm/references/routing-and-briefs.md) to identify providers.

- Run a fresh preflight for every `init` and `resume`, and before adding workers in a later turn. Run `codex_status`, `coding_bridge_status(verify_new: true)`, and `swarm(action="models")`. Build the **Hard Verified Ready Allowlist** from this turn's results. Include Codex only when `codex_status.logged_in === true`, and include a `coding-bridge` provider only when its exact slug is in `coding_bridge_status.ready_providers`. Use that allowlist for every external worker and reviewer.
- With zero ready external providers, fall back to native `/swarm` using capable native Antigravity models for proposals and review. For external-backed workers, use a lightweight native shell model such as `Gemini 4 Hydrogen` (never `claude-opus-*`) to invoke the assigned external model through its local bridge CLI.
- **HARD RULE — Zero autonomous model switching**: **NEVER** call `swarm(action="model", ...)` on the Coordinator itself or on any worker in response to `[quota]` low-quota warnings or capacity notices, and **NEVER** silently switch to Claude Opus/Sonnet or another model family. On low-quota warnings, stay on the current model; if quota is truly exhausted, pause and ask the user (who can manually switch in Feishu via `/model <model> [effort]`). Only call `swarm(action="model", ...)` when the user explicitly names the target model.
- Load `swarm_pane` before adding workers. Write `<appData>/brain/<conversation id>/.system_generated/swarm/plan.json` as directed by `swarm_pane` and show the exact `open_board` value from `swarm` on its own line after spawning.
- Use `workspace: "inherit"` for read-only researchers, reviewers, and monitors. Use `workspace: "share"` for writers and asset producers under the shared Swarm rules. For evolve and optimize proposals, direct every edit and bridge `cwd` to the exact engine-assigned `workspaceSeed`. Submit that path as `input.workspace` since the engine requires `input.workspace === workspaceSeed`, even when Swarm gives the child a separate working copy. External reviewers use the isolated evidence parent as their bridge `cwd`.
- Child Swarm workers must never call `call_mcp_tool`. Use the local bridge CLIs in the [worker briefs](references/worker-briefs.md). Forbid web search inside external Codex and `coding-bridge` workers. Route authorized lookups to native `@web-researcher`.

## Start and drive a run

1. Ground the intake in the actual baseline and evaluator. Ask one focused question at a time on interactive desktop, or send a batched questionnaire in Feishu, headless, or `--fast` mode. Run `ambiguity` on collected answers before `init`.
2. Read [the engine specification](references/algorithm-spec.md) for config, requests, phases, and limits. Pass the current preflight to `init` or `resume`.
3. **Single-proposer (`slots === 1`) & multi-proposer selection/dispatch**:
   - **Single-slot loop (`config.profile.slots === 1`)**: Run a tight serial cycle with zero inter-slot wait: `select` → dispatch assigned proposer (e.g. one strong model such as `codex-bridge` `gpt-6.3-astra` with `reasoning_effort: "high"` rotating across `reflective_diff`, `structural_rewrite`, `pareto_explore`, and `combine` roles) → optional on-demand `request-research` / `record-research` → resume same proposer thread → validate workspace → `submit` → optional bounded `retry-eval` → `verify-eval` (parallel seat replay prep when `evaluationPolicy` is enabled) and ordered signed `vote`s → `close-round` → immediate next `select`.
   - **Multi-slot loop (`config.profile.slots > 1`)**: When multiple verified ready proposers exist, use `select-batch` (or `select` with `{"parallel": true}`) to allocate up to `slots` concurrent tickets with isolated `workspaceSeed`s and cross-family proposer diversity. When `config.evaluationPolicy` is enabled, `submit`, `retry-eval`, and `verify-eval` run external evaluator subprocesses outside `writer.lock` via fenced evaluation jobs, so multiple slot evaluations overlap safely while `status`, research recording, and `stop` remain responsive.
   - Give each writer its engine-assigned `workspaceSeed`, exact `parentId`, `intent` (`exploit`, `explore`, or `combine`), `editBudget`, `protectedMetrics`, and compact `parentComparison`. Publish each proposal with `submit`. On a transient `v2` `EVALUATOR_PROCESS_FAILURE`, inspect the redacted `failure` diagnostic (`stage`, `invocationId`, `exitCode`, `signal`, `stderrSnippet`) and optionally call `retry-eval` once (bounded, idempotent under `requestId`, without double-charging the proposer). Run `verify-eval` and collect a signed `vote` in seat order for each verifying ticket. Advance the round with `close-round` once all active tickets in the round are resolved.
4. Keep the panel blind to earlier votes. Only a passing replay and unanimous current `PASS` votes admit an immutable candidate. An eligible veto gets one repair with fresh review. The engine performs the sealed release evaluation after choosing a finalist.
5. **GEPA-style score logging (every step & round)**: After `init`, every `submit`/`retry-eval`, every `vote` admission, and every `close-round`, the engine automatically appends structured events to `<runDir>/run_log.jsonl` and human-readable lines to `<runDir>/progress.log`, and returns `scoreSummary` (with `minibatchBefore -> minibatchAfter`, `validationDisplay`, `Δparent`, `Δbest`, `Δbase`, per-objective breakdown, and Pareto front updates). Always inspect `all-in-1-swarm-evolve log --tail N` (or `scoreSummary`) and report crisp GEPA-style before/after score deltas on the board and in user updates—never leave step scores opaque.
6. Summarize the `report` with run ID, phase, baseline, `endpointIncumbent`, finalist scores, per-ticket provenance (`proposer`, `intent`, `selectedParent`, `parentDisplay -> candidateDisplay`, `endpointDelta`, `objectives`, `researchCards`, `archiveContribution`, `admissionRoute`), Pareto front (`pareto.objectiveFront`), `gepaLog.progressText`, public evidence, and consumed budget. Keep all candidate changes isolated until the user confirms apply. Existing `v1` runs stay strictly pinned to `v1` semantics and state hashes; new runs default to `v2`. Submit each mutation with a unique `requestId` and reuse that ID and payload for a retry.

## Review and apply a release

When the run reaches `RELEASE_READY`, read the finalist's `manifest.json` under `bundles/<status.release.bundle>/` in the run directory. Verify that its `content_sha256` matches `status.release.bundle` and show the user the run ID, that `content_sha256`, and all changed paths from `manifest.files[].path`.

Confirm the user's explicit intent to apply that exact bundle after showing the digest and paths. Never auto-apply. (In Feishu, `feishu-bridge` enforces a preview-first gate showing the Best Pick card with `content_sha256` and changed paths before permitting an `apply` turn, so when the Feishu guard notes the user already reviewed and confirmed via the `apply` command, recheck `RELEASE_READY` for that exact bundle and invoke engine `apply` in that turn.) Once confirmed, recheck that the run is still `RELEASE_READY` for the same bundle, then call engine `apply` with its `content_sha256` as `bundle`. Surface repository conflicts and preserve user edits.


## Proposer web research (board-routed & engine-tracked)

- **Every proposer** (whether `slots === 1` or multi-slot, in both `evolve` and `optimize` modes) may request external web research whenever needed during its ticket—not only when the bandit pre-attaches `researchTask`. Set `profile.research: true` and `profile.researchMode: "on-demand"` to disable automatic bandit pre-scheduling while keeping on-demand `request-research` available.
- Requests MUST be posted on the Swarm message board addressed to `@web_searcher` (alias `@web-researcher`) with the ticket ID and concrete lookup query. External CLI proposers never search the web directly.
- If `select` already returned a pre-scheduled `researchTask`, dispatch `@web_searcher` directly against that operation without calling `request-research` a second time. When a proposer requests an on-demand lookup mid-task, the Coordinator calls `all-in-1-swarm-evolve request-research` (with `ticket`, `query`, optional `bottleneck` — up to 3 cards per ticket), dispatches native `@web_searcher` (`search_web`), records the pinned 4-field research card via `all-in-1-swarm-evolve record-research` (binding its `operation` and `researchReceipt`), and posts/forwards the frozen card (`#seq` + `researchReceipt`) back to the asking proposer to resume via `codex-bridge reply` / `coding-bridge reply`.
- Proposers cite the card `#seq` and frozen `researchReceipt` (and the complete ordered `researchReceipts` array whenever multiple cards were used) in their submission; the engine logs every research reference in `run_log.jsonl`, `progress.log`, and `report`.
