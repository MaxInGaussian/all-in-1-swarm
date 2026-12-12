# Scheduler regression experiment

Run `node --test evolve-engine/test/policy-simulation.test.mjs`. TAP diagnostics include held-out means, paired differences and component costs. The experiment uses the engine’s scheduler, panel selection, budget arithmetic, archive, reward functions, trust update and statistical tests. Workers, evaluator responses, reviewer outcomes and timing are synthetic. Separate engine tests exercise signatures, replay, recovery and release.

## Workload

Two components start at reliability 0.5. End-to-end reliability is their product. Two workers favor opposite components. A third targets the weaker measured component and has a lower ceiling. The roster declares the first two workers’ metric specialties and the third worker’s flexible focus. These declarations tell the scheduler which component a worker targets. They reveal neither its ceiling nor any future draw. An unstaffed target and a repeatedly unsuccessful specialist can trigger a backup proposal. Non-contributors can also serve as integrators.

A duplicate of the baseline or a prior draft incurs proposal cost and no evaluator calls. A critic observes a noisy screen and the parent’s public scores. An independent revision by the original proposer costs another proposal, a quarter unit of critic work and another screen. The better observed screen wins. An integrated proposal must have a distinct eligible worker, a common ancestor, sufficient estimated improvement above the public noise bounds and a funded panel. It competes for dispatch through the scheduler. Optimize can only combine within its escape allowance.

Public confirmation uses eight noisy pairs, a 0.01 effect floor and a one-sided sign test at 0.05. Screened variants can stop on exact futility. Only unconditional observations and randomized audits enter calibration. A latent improvement that fails confirmation counts toward false elimination. The sealed split has independent noise and a split-specific shift. Utility is its observed score on release and 0.25 otherwise.

## Accounting

Each experiment caps one resource at 32 money units, 32 active time units or 216 calls. It reserves two baseline calls and sixteen sealed calls, including for runs without a release. Each proposal costs one money and time unit. An evaluator call adds 1/16 money and 1/8 time except in the free-evaluation scenario. Active time sums worker durations across the batch.

The simulated panel has two independent reviewers. Funding includes replay and a possible retry for each seat. A reviewer passes on the first attempt, costing one replay and 0.125 units each of money and time. The benchmark disables optional archive resampling. It releases unused capacity after each batch. Tests check the cap, duplicate call count, reviewer spending, and Optimize escape count.

## Gates and interpretation

Seeds 0–199 and their overlapping subset 24–199 retain the comparisons with the strongest single family, independent chains, sequential search, v2, and the same-roster fidelity policy. The two-family fidelity comparison remains separate. Seeds 400–799 repeat the strongest single-family and fidelity checks and measure two paired changes to the full policy, removing the flexible family and disabling critique.

Full must beat the strongest single family and match or beat fidelity. The marginal comparisons allow half the public minimum effect (0.005) on the smaller development cohorts and the engine’s practical gain threshold (0.002) on the 400-seed cohort. These tolerances are absolute score differences. A passing comparison can have a small negative mean. These are regression checks on a known synthetic workload, not independent evidence that adding a family improves every run.
