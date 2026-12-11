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
- Research starts disabled. The profile applies higher latency and cost penalties, a three-round minimum and patience window for stagnation, and up to `maxEvalRetries: 1` bounded retry on transient `EVALUATOR_*` process failures.
- Surface `endpointIncumbent`, `intent`, `selectedParent`, `endpointDelta`, `archiveContribution`, and `admissionRoute` from `report` in run summaries.

`status`, `resume`, `stop`, and `apply` use the shared engine commands. Keep the
selected repository and state directory, and pass `--run ID` when choosing among
multiple runs (in Feishu, `feishu-bridge` tracks your active run automatically
per chat and streams live per-round score and best-pick cards, while still
honoring explicit `--run ID`). Changing the mode of an existing contract
requires a new run.


- **HARD RULE — Zero autonomous model switching**: Follow `/all-in-1-swarm` and `/all-in-1-swarm-evolve`: **NEVER** call `swarm(action="model", ...)` on the Coordinator or any worker in response to `[quota]` low-quota warnings (and never autonomously switch to Claude Opus/Sonnet). If quota is truly exhausted, pause and let the user switch manually (e.g. `/model <model> [effort]` in Feishu).

## Proposer web research (board-routed)

- Every proposer may request web research (novel craft, prompt/context engineering, Grill-Me harness patterns) whenever needed during evolution.
- Requests MUST be posted on the Swarm message board addressed to `@web_searcher` (alias `@web-researcher`). External CLI proposers never search the web directly.
- `@web_searcher` runs native Google Search (`search_web`) and posts structured, pinned research cards back on the board (`#seq` plus exact URLs and snippets). Proposers cite the card `#seq` in their proposal rationale.
