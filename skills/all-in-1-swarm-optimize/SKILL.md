---
name: all-in-1-swarm-optimize
description: >-
  Refine a working baseline with a scored, budgeted Swarm search. Use
  /all-in-1-swarm-optimize for focused improvements or to inspect, resume,
  stop, or apply an existing optimization run.
---

# `/all-in-1-swarm-optimize`

Use this mode to improve an established baseline against a measurable target.
Pin the primary metric, change boundary, and regression floors up front.

## Shared workflow

Follow the [evolution coordinator](../all-in-1-swarm-evolve/SKILL.md) with
`config.mode: "optimize"` when initializing a new run. Use the same
`all-in-1-swarm-evolve` binary and preserve the run ID on later turns.

1. Read the [interview protocol](../all-in-1-swarm-evolve/references/interview-protocol.md).
   Keep the full ambiguity and evaluator gate. Desktop asks one question at a
   time. Feishu, headless, and `--fast` use batches.
2. Freeze the working baseline, objective, floors, scope, tests, and budgets.
   Use the [algorithm specification](../all-in-1-swarm-evolve/references/algorithm-spec.md)
   to choose a fidelity tier and construct the initialization payload.
3. Drive ticket selection, evaluation, and review with the
   [worker briefs](../all-in-1-swarm-evolve/references/worker-briefs.md).
   Admission requires passing replay evidence and unanimous current votes.
4. Report the chosen finalist and sealed release outcome. Apply only when
   requested and the selected run reaches `RELEASE_READY`.

## Optimize priors (`v2` defaults)

- Default to 16 attempts and eight rounds, defaulting to bounded `endpointIncumbent` refinement (`exploit`, `incumbentAnchor: 0.50`) with an explicit exploration fraction (`exploreFraction: 0.25`).
- Enforce localized parent-relative edit budgets on `exploit` tickets (`exploitMaxUnits: 2`, `exploitMaxPatchBytes: 8192`) pre-eval while preserving the cumulative baseline patch cap.
- Use two archive islands and two `v2` behavioral cells, with migration every two rounds and cross-round `combine` eligible after `combineCooldown: 2` ordinary dispatches.
- Sample up to eight reflection cases plus the fixed anchors.
- Research starts disabled for *automatic* bandit pre-scheduling (or set `research: true` with `researchMode: "on-demand"` explicitly), while **on-demand proposer-requested research** (`request-research` -> `@web_searcher` -> `record-research`) remains available to any proposer whenever a native `research` arm is included in preflight readiness. The profile applies higher latency and cost penalties, a three-round minimum and patience window for stagnation, and up to `maxEvalRetries: 1` bounded retry on transient `EVALUATOR_*` / `PID_TRACKING_*` process failures.
- Surface GEPA-style per-step and per-round score progression from `all-in-1-swarm-evolve log` and `report` (`baseline -> parent -> candidate`, `Δparent`, `Δbest`, per-objective breakdown, Pareto front updates, `endpointIncumbent`, `proposer`, `intent`, `selectedParent`, `endpointDelta`, `archiveContribution`, `admissionRoute`, and cited `researchCards`) in every run update and final summary.
- When `config.profile.slots === 1`, follow the tight serial single-proposer loop immediately after `close-round` (no inter-slot wait). When `config.profile.slots > 1` and multiple ready proposers are configured, dispatch heterogeneous proposers concurrently via `select-batch` (or `select` with `parallel: true`), and enable `config.evaluationPolicy` to run candidate evaluations outside `writer.lock`.

`status`, `resume`, `stop`, and `apply` use the shared engine commands. Keep the
selected repository and state directory, and pass `--run ID` when choosing among
multiple runs (in Feishu, `feishu-bridge` tracks your active run automatically
per chat and streams live per-round score and best-pick cards, while still
honoring explicit `--run ID`). Changing the mode of an existing contract
requires a new run.


- **HARD RULE — Zero autonomous model switching**: Follow `/all-in-1-swarm` and `/all-in-1-swarm-evolve`: **NEVER** call `swarm(action="model", ...)` on the Coordinator or any worker in response to `[quota]` low-quota warnings (and never autonomously switch to Claude Opus/Sonnet). If quota is truly exhausted, pause and let the user switch manually (e.g. `/model <model> [effort]` in Feishu).

## Proposer web research (board-routed & engine-tracked)

- **Every proposer** (across all parallel slots) may request web research whenever needed during optimization.
- Requests MUST be posted on the Swarm message board addressed to `@web_searcher` (alias `@web-researcher`) with the ticket ID and query. External CLI proposers never search the web directly.
- Coordinator registers the on-demand lookup via `all-in-1-swarm-evolve request-research`, lets `@web_searcher` run native Google Search (`search_web`), pins the 4-field research card via `record-research`, and hands the `#seq` + `researchReceipt` back to the proposer to resume and cite in its proposal.
