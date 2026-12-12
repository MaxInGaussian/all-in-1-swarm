# Scheduler regression experiment

Run `node --test evolve-engine/test/policy-simulation.test.mjs` from the repository root. The TAP diagnostics include the sample means and paired differences. The benchmark uses the production scheduling, reward, parent sampling, archive, trust update and statistical decision functions. Proposals, critique, timing and judges are simulated. The CLI tests separately cover signing, recovery, verification and release.

## Population and measurements

Two components start at reliability 0.5. End-to-end reliability is their product. Two local workers favor opposite components. A third worker targets the weaker measured component but has a lower ceiling. The simulator generates noisy observations of both components. The scheduler sees only those observations and the public results.

One noisy screen costs one call. A critic sees the screen and may request one independent revision from the same proposer. That costs another proposal, a quarter unit of critic work and another screen. The better screen wins. The simulator gives no worker access to the latent score or to future draws.

Public admission requires a one-sided fixed-horizon sign test with eight noisy pairs, a 0.01 effect floor and 0.05 significance level. Eligible variants may skip confirmation after screening or stop on exact futility. A latent improvement that fails admission counts as a false elimination. A fresh sealed comparison uses separate noise and a split-specific shift. Utility is the measured sealed score on release and 0.25 otherwise. Ground truth is available to the generator, judges and diagnostics only.

## Comparisons

Each experiment limits one resource at a time to 32 money units, 32 time units or 216 calls. A proposal costs one unit of money and time. Parallel time uses the slower proposal. Each call adds 1/16 money and 1/8 time except in the free-evaluation experiment. Every run reserves 16 calls for sealed evaluation. Unaffordable batches contribute no outcomes.

- Self-MoA repeats a single family. Each family runs separately. The gate uses the strongest mean.
- Independent workers keep separate parent chains. The roles comparator rotates families over a shared incumbent.
- The v2 comparator uses the legacy operator chooser, weights, rewards and parent rule.
- Fidelity and full share a roster. Full adds adaptive transfer of observed improvements between parents. Local Optimize proposals all share one incumbent, so this switch has no effect for an all-reflective roster. The v2 comparison exercises the difference in local search and trust adjustment.
- The two-family fidelity comparison separately removes the third arm. Changing the roster changes both proposal quality and exploration costs.

The regression cohorts are seeds 0–199 and the overlapping subset 24–199. Seeds 0–23 also give a component breakdown. The first two cohorts are development checks. Their mean differences are neither independent replications nor significance claims. The test exercises one synthetic distribution. Performance on a repository or on other worker mixes requires its own measurements.

## Additional seed check

The review run also evaluated seeds 200–399 with the same budgets. These are mean sealed utilities in the synthetic workload. The Self-MoA column takes the maximum of the three single-family means for that scenario.

| Mode and cap | Full | Fidelity | Two-family fidelity | Self-MoA | v2 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Evolve money | 0.80787 | 0.75325 | 0.75630 | 0.71686 | 0.73770 |
| Evolve time | 0.83150 | 0.78459 | 0.79649 | 0.73337 | 0.77543 |
| Evolve calls | 0.79713 | 0.73375 | 0.73454 | 0.68857 | 0.69266 |
| Evolve time with free evaluation | 0.93165 | 0.90518 | 0.92623 | 0.78241 | 0.89487 |
| Optimize money | 0.79746 | 0.79746 | 0.80833 | 0.71686 | 0.77322 |
| Optimize time | 0.82913 | 0.82913 | 0.84497 | 0.73337 | 0.80671 |
| Optimize calls | 0.78776 | 0.78776 | 0.79652 | 0.68857 | 0.73159 |

Two families did better in this Optimize workload across both seed sets. In Evolve with free evaluation the two-family mean was also higher on seeds 0–199 (0.93012 versus 0.92594). That difference reversed on seeds 200–399. This check does not establish a universal advantage from adding a family. The automated two-family comparison gates the three paid Evolve budgets. The same-roster and Self-MoA comparisons cover all seven scenarios.
