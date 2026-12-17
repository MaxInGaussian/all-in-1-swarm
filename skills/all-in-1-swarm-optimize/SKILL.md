---
name: all-in-1-swarm-optimize
description: >-
  Refine a working baseline with a scored, budgeted Swarm search. Use
  /all-in-1-swarm:optimize (or legacy /all-in-1-swarm-optimize) for focused
  improvements or to inspect, resume, stop, or apply an existing optimization run.
---

# Focused refinement

Use the [Evolve lifecycle](../all-in-1-swarm-evolve/SKILL.md) with config.schema_version 3 and mode optimize. Anchor reflective edits to the release-eligible incumbent. Keep other metrics above their floors. Honor editBudget and submit a signed `predictedGain` in normalized millionths before evaluation. Follow the [response and signing protocol](../all-in-1-swarm-evolve/references/worker-briefs.md). Compare observed gain with prediction. Shrink after poor agreement and expand after reliable improvements. Spend escape attempts only within the engine allowance. Stop on sustained lack of practical improvement or exhausted budget. Report endpoint deltas in original units and the trust radius.

With one slot, select again immediately after each continuing round. With multiple slots, dispatch the funded batch in isolated workspaces. Keep the local batch on its assigned incumbent. On-demand research remains available through a ready native researcher even when automatic scheduling is disabled. Follow the Evolve handoff and replay rules for the run's frozen version.
