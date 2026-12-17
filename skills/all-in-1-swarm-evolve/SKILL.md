---
name: all-in-1-swarm-evolve
description: >-
  Run a scored, budgeted Swarm search over a frozen artifact baseline. Use
  /all-in-1-swarm:evolve (or legacy /all-in-1-swarm-evolve) to explore
  improvements or to inspect, resume, stop, or apply an existing evolution run.
---

# Scored discovery

Follow [shared execution rules](../all-in-1-swarm/SKILL.md) for permissions, readiness and quota. Use the zero-dependency all-in-1-swarm-evolve CLI. Route status, log, report, explain, stop, resume and apply directly, retaining the run ID.

1. Follow the [interview](references/interview-protocol.md) and [engine contract](references/algorithm-spec.md). Freeze baseline, mutable units, private evaluator, practical gain, hard and release floors, budget and independent reviewers. Use config.schema_version 3 and mode evolve for new runs. Validate with plan --input before init.
2. Use select-batch and forward workerBrief plus scoped evidence. Adaptive islands explore structure, reliability, refinement and recombination. Preserve useful specialists while tracking feasible Pareto volume, occupied cells and resolved failures. Follow [worker handoff](references/worker-briefs.md).
3. Submit signed proposals. Run verify-eval and blind vote for each requested seat. Retry an infrastructure failure only within the contract. Close each round once all tickets settle. Inspect log and budget. Continue until discovery saturates, the target is met or a limit binds.
4. Report the eligible endpoint incumbent, evidence, trade-offs and hidden decision. Apply only after explicit approval of the exact release-ready bundle and paths. Preserve the run for audit.

With one slot, use `select`, submit, verify, vote and close the round. Select again immediately if the run continues. With several slots, dispatch the funded batch concurrently with separate workspaces. Settle every ticket and any funded repair before closing.

Any selected proposer may request research. Use an existing `researchTask` directly. For a new query call `request-research`, dispatch the assigned native researcher, then call `record-research` and return the frozen card to the proposer. Use `profile.researchMode: "on-demand"` to disable automatic v2 scheduling. Sign the complete ordered `researchReceipts` array for multiple cards.

Keep existing v2 contracts pinned. When `evaluationPolicy` is present, follow the [fenced job recovery rules](references/algorithm-spec.md) and [parallel replay protocol](references/worker-briefs.md). Retry eligible evaluator or PID tracking failures with `retry-eval` within the funded limit.
