# Evolution engine operations

The **ShinkaEvolve × GEPA × Swarm** loop uses ShinkaEvolve-style island archives, novelty screening, and weighted parent selection. GEPA-style public case scores and actionable diagnostic traces (ASI) feed reflection and Pareto search. Native Swarm dispatches heterogeneous workers and independent reviewers. The engine selects each ticket, budgets work, freezes evidence, and decides admission and release.

## CLI and state

The installer provides `~/.local/bin/all-in-1-swarm-evolve`. From a checkout the equivalent entry point is `node evolve-engine/bin/all-in-1-swarm-evolve.mjs`. The engine uses Node 20 or newer and the standard library. The optimizer uses this same binary with `config.mode: "optimize"` at initialization.

```sh
printf '[]\n' | all-in-1-swarm-evolve ambiguity --input - --json
all-in-1-swarm-evolve init --repo . --state-dir "$RUN_STATE" --run parser-search --input "$INIT_JSON" --json
all-in-1-swarm-evolve status --repo . --state-dir "$RUN_STATE" --run parser-search --json
all-in-1-swarm-evolve report --repo . --state-dir "$RUN_STATE" --run parser-search --json
```

`RUN_STATE` is an absolute directory outside the repository. The default is `~/.local/share/all-in-1-swarm/state/evolve`. `--repo` defaults to the current directory. Use `--run` once a run ID is known, and preserve the same repository and state root for every step. `--input FILE` and `--input -` select a JSON file or stdin. `--json` emits one result or error object on stdout. Exit codes are 0 for a result, 1 for runtime errors, 2 for usage or contract errors, 3 for state or conflicts, 4 for evidence or evaluation errors, and 5 for resource limits.

Every mutation requires a unique `requestId` in its JSON object. Retrying the same mutation requires the same ID and payload. A committed request replays its saved response, and a reused ID with a different payload returns `CONFLICT`. After interruption, retry the outstanding request and inspect status before dispatching more work. The journal can reuse completed operations or mark an operation with an unknown outcome incomplete and charge its reservation.

| Command | JSON input in addition to `requestId` and effect |
| --- | --- |
| `ambiguity` | Answer array or `{ "interview": [...] }`, without `requestId`. Returns the gate and next item. |
| `init` | `config`, `preflight`, `inputs`. Freezes the baseline and runs its public evaluation. |
| `status` | No input. Shows phase, current ticket, missing evidence, budget, disputed rules, and release bundle. |
| `log` | No input (`--tail N` optional). Returns GEPA-style structured event stream (`run_log.jsonl`), human-readable `progressText` (`progress.log`), and current `pareto` snapshot. |
| `select` | Optional `parallel: true`. Returns the active ticket (serial default) or selects the next funded ticket up to `config.profile.slots` with cross-family diversity, a `workspaceSeed`, `brief`, and optional `researchTask`. `closeRound: true` indicates the round can be closed. |
| `select-batch` | Optional `count` (defaults to `config.profile.slots`). Selects up to `count` concurrent tickets in the current round for heterogeneous multi-proposer execution, preferring distinct model families and roles across in-flight tickets. |
| `request-research` | `ticket`, `query`, optional `bottleneck`, optional `arm`. Dynamically attaches a budgeted native `@web-researcher` dispatch to any `SELECTED` ticket (up to 3 per ticket, available in both `evolve` and `optimize` modes) so any proposer can request external references mid-task. |
| `record-research` | `ticket`, `card`, `dispatchReceipt`, optional `operation`. Settles an assigned or on-demand research dispatch and returns the frozen `researchReceipt` (`researchReceipts` when multiple), updated brief, and `researchCards`. |
| `submit` | `ticket`, `workspace`, `hypothesis`, `researchReceipt` (or `researchReceipts` / `null`), `dispatchReceipt`. For v3 Optimize include the optional signed `predictedGain` in positive normalized millionths up to 1000000. Uses the assigned workspace and imports a scoped proposal. Enforces `v2` parent-relative `editBudget` (`PARENT_UNIT_LIMIT`, `PARENT_DIFF_LIMIT`) pre-eval on `exploit` tickets, logs GEPA-style subsample + valset deltas to `run_log.jsonl` / `progress.log`, and returns `scoreSummary` on `v2` runs. |
| `retry-eval` | `ticket`. Bounded (`maxEvalRetries`, default `1`) `v2` retry of public evaluation for an `INCOMPLETE` `EVALUATOR_*` failure, reusing cached valid reflection receipts without re-charging the proposer. |
| `verify-eval` | `ticket`, `bundle`, `planEpoch`, `seat`. Runs the public replay for the expected seat and returns its receipt, read-only evidence paths, brief, operation, and reviewer. |
| `vote` | The replay identity above, `receipt`, `verdict`, `findings`, `dispatchReceipt`. Uses the latest replay response for that seat and retry. |
| `close-round` | No additional fields. Closes resolved slots, updates archive and lessons, and finalizes a release if due. |
| `resume` | `preflight` with fresh readiness. For v3, both init and resume require explicit `state: "READY"` on each arm and reviewer from this preflight. Omit unavailable workers. Optional `billingPool` groups charges for either role. For `PAUSED_DEADLOCK`, add `adjudication` with `contract`, exact `rules` from `status.disputedRules`, and the user's nonblank `clarification`. Pending apply recovery can return an `APPLIED` result. |
| `stop` | No additional fields. Pauses in `STOPPED`. A selected but unsubmitted ticket is cancelled. |
| `apply` | `bundle` matching the `RELEASE_READY` finalist. Applies the journaled manifest to the frozen inventory. |
| `report` | No input. Shows lineage, frontier, `pareto` (front tags & per-objective Pareto holders), `gepaLog` (`logPath`, `jsonlPath`, `progressText`), `endpointIncumbent`, `ticketSummary` (`proposer`, `intent`, `selectedParent`, `parentDisplay`, `candidateDisplay`, `deltaDisplay`, `objectives`, `researchCards`, `endpointIncumbent`, `endpointDelta`, `archiveContribution`, `admissionRoute`), votes, replay receipts, and public release status. Derives new columns in memory for legacy `v1` runs without mutating state. Hidden evidence is represented only by its outcome. |
| `materialize` | Optional `artifact`, `bundle`, or `snapshot` selector (at most one), and optional `destination`. Exports the baseline by default to a fresh temporary directory, outside the project and state paths. Uses no `requestId`. |

## Initialization contract

Use the passed interview records, repository evidence, and readiness from the current turn. The checkout's `evolve-engine/lib/contract.mjs` defines exact shapes and defaults, and `evolve-engine/test/fixtures.mjs` contains a complete fixture payload. The fixture's test adapter is for exercising the protocol. Use an actual isolated evaluator adapter for a release run.

| Payload area | Required evidence and fields |
| --- | --- |
| `config` | `mode`, `goal`, relative-path `inventory`, `environment` digest, `interview`, `scope`, `evaluation`, `release`, `limits`. An optional seed makes search reproducible. `profile` may override mode defaults. |
| `config.scope[]` | `id`, `path`, `kind` (`file`, `key`, `block`), `media` (`code`, `prompt`, `json`, `yaml`, `toml`), `key` (path array or `null`), `block` (index or `null`), `operations`. Represent an intentional create or delete as a file unit. |
| `config.evaluation` | `tier`, `runner`, `verifierRunner`, `aggregation` digest, `coords`, `invariants`, `reflection`, `validation`, `anchors`, `hiddenPrivateRef`. Coordinates declare `id`, `source` (`combined`, `metric`, `instance`), `field`, `direction` (`max` or `min`), decimal-string `low` and `high`, and nullable `hardFloor`. Exactly one coordinate uses `combined_score`. Each invariant has `id`, `description`, `evidenceRule`. |
| Runner | Absolute executable at `argv[0]`, `executableHash`, `assets` digests for pinned external inputs, `boundary`, `timeoutMs`, `maxOutputBytes`, and nullable `maxMemoryBytes`. Absolute file arguments must be pinned assets. Keep assets outside the repository. |
| Splits | Each descriptor contains `id`, `cases`, `inventoryHash`, and `groupsHash`. Cases and case groups are disjoint across reflection, public validation, and hidden release. `anchors` are fixed members of the reflection split. |
| `config.release` | `endpoint`, normalized `minimumGain` and per-coordinate `floors`, nullable `publicTarget`, and `hiddenPlanHash`. Normalized scores, probabilities, and fractional progress thresholds use integers on a scale of 0 to 1,000,000. |
| `config.limits` | `evalCalls`, `dispatches`, `activeMs`, integer `money`, `currency`, and `hiddenReserve` containing those four budget counters. `attempts` and `rounds` have mode defaults. `diffBytes` caps the UTF-8 patch at 96 KB (96,000 bytes) or a lower configured value. |
| `preflight` | `{ preflight, arms, reviewers }` with a digest of readiness evidence, stable principals, provider/model/attested family, transport, cost/time estimates and limits. Arm role and ID come from `contract.mjs`. Reviewers specify `native` and use `transport: "native"` when true. |
| Private `inputs` | `hidden: { split }`, `groups` keyed by split ID, `assets` mapping content digests to absolute filenames, `newModes`, `rubric` or `null`, and a locally generated 32-byte `coordinatorKey` encoded as hex. Keep this payload and key with the coordinator, outside worker paths and board messages. |

Use engine `hash(domain, value)` from `canonical.mjs` for structured digests. Split inventory uses `hash("split-inventory", cases)`, and group membership uses `hash("split-groups", groups[split.id])`. Pass `hash("hidden", inputs.hidden)` as `hiddenPrivateRef` and `hash("release-plan", inputs.hidden)` as `hiddenPlanHash`. Executables and assets use `sha256(bytes)`. For rubric or new-file modes, follow their digest and parser contract fields in `contract.mjs`.

Each adapter receives JSON on stdin with `version`, `purpose`, `split`, `cases`, `seed`, `block`, `panel`, `boundary`, `maxMemoryBytes`, `workspaces`, `assets`, and `rubric`. Standard output is evaluator JSON with finite numeric `combined_score`, boolean `correct`, and one boolean `checks` entry per invariant. Include `metrics` and `instance_scores` required by the declared coordinates, and optional `asi_trace` entries shaped as `{ unit, diagnosticCode, suggestedAction }` (with optional `caseId` and `judge` provenance in `v2`) for public reflection. A rubric judging call returns `observations` and `ballots` as its result. An `isolated:<adapter>` wraps output as `{ boundary, result }` and owns enforcement of process isolation and resource limits. The evaluator must use this boundary for hidden release. `local-trusted` is available for a public-only verifier runner with `maxMemoryBytes: null`.

### `v2` Evaluator adapter contract checklist

- **Split & stage independence:** Keep `reflection` (cheap minibatch screen) separate from `validation` (full public split) and `hidden` (sealed holdout). Never reuse a cached `reflection` artifact or generated rollout for `validation` or `replay`; distinguish audit-replay from fresh regeneration.
- **Cache key coverage:** The engine's `v2` evaluation cache key binds `contractHash`, candidate `(artifact, snapshot)`, `purpose`, `split`, `cases`, `caseGroups`, `seed`, `block`, `panel`, `environment`, and `runner` (including `executableHash` and pinned `assets` digests). Only successful public `reflection` invocations are cached; failed or `validation`/`hidden` calls are never reused from reflection cache.
- **Failure & stderr contract:** On non-zero exit or signal during public evaluation (`purpose !== "hidden"`), the engine persists deterministic, redacted, size-capped `{ stage, invocationId, exitCode, signal, stderrSnippet }` diagnostics, charges spend once per invocation, marks the ticket `INCOMPLETE` with `quality = null` (never `0` on bandit arms and never admittable), and permits up to `maxEvalRetries` (default `1`) bounded `retry-eval` calls under unique idempotent `requestId`s. Hidden failures never persist stderr or diagnostics.
- **Rubric & protocol alignment:** Verify that any simulated user/interviewer instructions inside the evaluator adapter match the rubric and judge instructions so candidates are not penalized by contradictory harness prompts.

## Search profiles and evaluation fidelity

Choose `config.schema_version = 3` for adaptive search. Run `schema init`, `example --mode optimize` and `plan --input FILE` before init. V3 requires an affordable proposal, panel, baseline and hidden reserve. Use pinned evidence identifiers and record arm effort, serviceTier, billingPool, cliVersion, capabilityDigest and policyDigest. Reflection and validation groups are frozen. Policy randomness derives from the experiment key. Execution leases are scoped to each run and request.

V3 uses F0 inventory checks, F1 invariants, F2 stratified screening, F3 expanded public cases, F4 confirmation, F5 replay and independent review, and F6 sealed release. The default fixed test stops on exact futility. Opt into betting with `profile.criterion = "savi"`. Keep the signed critique protocol disabled unless a different model family and budget are available. With `profile.critique = true`, handle CRITIQUING by submitting the structured critique and its signed dispatchReceipt. Confidence uses millionths. Send the returned revision brief to the proposer for a fresh signed submission. On a crossover, consult cross.level and the ancestor and parent evidence before editing. Preserve the union when no revision is needed.

A v3 arm can optionally declare `focusMetric` as the ID of a measured metric or `bottleneck` for flexible coverage. A fixed specialty supplies a prior for routing. The engine updates this estimate from observed coordinate changes. A flexible worker can cover a missing specialty or back up a stalled, unsuccessful specialist. The same worker can independently serve as critic or integrator where contributor exclusions allow. Money and latency penalties apply after estimating transfer to a new parent.

A round freezes its opening archive and uncertainty bounds for marginal hypervolume, quality-diversity and novelty rewards. Siblings each earn their standalone contribution. Paired endpoint gains share the frozen baseline and drive local trust updates. An unevaluated duplicate has no trust observation. Through six dimensions the dominated hypervolume is exact. Wider objectives report a deterministic approximation using 4,096 Halton samples and an analytic slice along the last axis.

Promotion calibration uses unconditional warm-up cases and independently sampled audits. It pairs the cheap score with the first full-validation observation so early futility does not censor the response. After a second incomplete vote from one seat the v3 ticket terminates with `VERIFIER_EXHAUSTED`, or with a blocking veto if one is on record. A repair inherits the earlier contributors and critic. Replaying the same candidate cannot clear an exclusion.

Omitting the version defaults to `version: 2` (`config.version = 2`, `state.version = 2`). Legacy `version: 1` runs remain strictly pinned to `v1` config/state semantics and hashes (no silent migration).

| Prior (`v2` defaults) | `evolve` | `optimize` |
| --- | --- | --- |
| Search goal | Explore diverse structural/Pareto improvements with stagnation incumbent refinement | Refine the `endpointIncumbent` with localized diffs and explicit exploration fraction |
| Attempts / rounds | 32 / 16 | 16 / 8 |
| Archive | Two islands, four `v2` behavioral cells (edit locality × signed metric balance), migration every four rounds | Two islands, two `v2` behavioral cells, migration every two rounds |
| Incumbent anchor & exploration | `incumbentAnchor: 0.30`; after 2 consecutive closed nonmaterial rounds (excluding repair-only rounds), reserves next ordinary slot for bounded `exploit` on `endpointIncumbent` | `incumbentAnchor: 0.50`; defaults to bounded `endpointIncumbent` refinement with explicit `exploreFraction: 0.25` |
| Parent-relative `exploit` budget | `exploitMaxUnits: 2`, `exploitMaxPatchBytes: 8192` (pre-eval fail-closed; baseline `diffBytes <= 96000` still enforced) | `exploitMaxUnits: 2`, `exploitMaxPatchBytes: 8192` |
| Reflection batch | Four sampled cases plus anchors | Eight sampled cases plus anchors |
| Operator bias & `combine` | Cross-round `combine` eligible at `slots >= 1` with `combineCooldown: 2` fairness guard; research enabled | More reflective diffs, research off by default, higher latency and cost penalties |
| Stagnation & retries | Four minimum rounds, four rounds patience, `maxEvalRetries: 1` | Three minimum rounds, three rounds patience, `maxEvalRetries: 1` |

The engine selects parents with `v2` incumbent anchoring, rank, score, coverage, and `1 / (1 + offspring)` decay so weaker specialists cannot systematically out-draw the best `endpointIncumbent`. Ticket `intent` (`exploit`, `explore`, or `combine`) is frozen deterministically from state at selection. When all Pareto coordinate gaps tie at `0`, `pareto_explore` falls back to any declared floor deficit or `config.release.endpoint` instead of the lexicographically first metric. A discounted bandit uses observed improvement (excluding `null`-quality infra failures), coverage, latency, and cost to select funded provider/model/role arms. `combine` is eligible across completed rounds (including at `slots = 1`) whenever a common-ancestor disjoint frontier pair exists and `combineCooldown` ordinary dispatches have elapsed. Enforced scope, parent-relative `exploit` budgets, exact duplication, and structural novelty precede measurement. Lessons attribute gains to a single unit only when exactly one parent-relative unit changed, marking multi-unit gains as `joint`. The candidate runs a guard on anchors, then a deterministic public reflection minibatch against its parent. An extra anchor-only observation can supply metrics for behavioral novelty. Full public validation follows promotion through this screen.

| Evaluation tier | Measurement and replay |
| --- | --- |
| `deterministic` | One full public trial. Each reviewer replay checks the normalized vector and invariant results against that trial. Hidden release uses candidate and baseline calls. |
| `noisy-statistical` | Paired candidate/control trials share a seed per block and use seeded order. The default is eight pairs with a one-sided exact sign test at `0.05` and normalized minimum effect `0.01`. Count only differences strictly above the effect floor. Replays check fresh public correctness and floors. Hidden release pairs against the baseline and enforces gain, floors, and significance. |
| `rubric-hybrid` | Run pinned integer rubric ballots with blinded order reversal. Aggregate each judge's two positions and use the median across judges. Review replays check fresh public correctness and audit the public ballot evidence. Optional `pairedStatistical` also runs the sign test. |

The minimum hidden reserve is two calls for deterministic, four for non-statistical rubric, and `2 × trialCount` for statistical tiers. Reserve active time at the runner timeout for each hidden call. Budget public screening, validation, and a replay plus up to two review dispatches for each chosen seat.

## Verify, release, and apply

- **Review admission.** Stage 0 rebuilds from the frozen baseline and hashed bundle in a fresh `mkdtemp` workspace. Each required seat gets its own replay and independently reviews read-only evidence. The engine prefers cross-family coverage and selects distinct principals. Tier A uses three independent external families, B two, B1 one external plus one native reviewer, and C two native reviewers. An unavailable panel or failed replay leaves `WAITING_VERIFIER`. Every current seat must vote `PASS` to admit.
- **Repair and refresh.** An evidence-backed hard `VETO` can open one budgeted repair for that root ticket. The manifest's `content_sha256` identifies the immutable bundle. A repair needs a new bundle and fresh approvals. On resume, disappearance of a reviewer still needed by the plan can trigger a new `planEpoch` and a return to seat zero. Prior votes remain in the audit trail. Two consecutive rounds with both `PASS` and hard `VETO` on the same bundle and epoch within each round lead to `PAUSED_DEADLOCK`. A clarification of those rules can resume the existing contract. Changes to the rules themselves require `init` for a new run.
- **Stopping and release.** The engine checks target, round and attempt limits, remaining resources, and stagnation. `stop` pauses explicitly. At natural completion, the engine freezes the best eligible admitted finalist and evaluates it on the private holdout against the baseline. Outcomes include `NO_FINALIST`, `NO_RELEASE`, and `RELEASE_READY`. Only the exact release bundle can be applied.
- **Apply.** Confirm the user's apply intent and use the selected bundle hash. `BASELINE_DRIFT` flags inventory divergence before the apply journal is created. `APPLY_CONFLICT` flags divergent contents during an interrupted or in-progress apply. The journal allows re-entry where each changed file still matches its before or after bytes and mode. Surface the error with its affected path when available and preserve the user's changes.

## Version 3 measurement rules

Freeze the experimental seed and policy. Trial order and seeds use stable ticket ordinals. Execution receipts remain local to each run. For statistical tiers the public comparison measures the release endpoint against the frozen baseline. The configured one-sided paired test qualifies the result. A separate, simultaneous Hoeffding interval governs exploratory archive replacement. Additional samples accumulate across challenges and never reopen the frozen release test. Attribution compares one identical validation block for the ancestor, both contributors, union and integration. A veto survives panel refresh and blocks that bundle.

For local Optimize batches, use the best evaluated step and its pre-evaluation forecast to adjust the opening radius once. Cancelled and unmeasured attempts supply no observation. Local patches share the incumbent. Transfer of gains from other parents is reserved for Evolve and eligible escape proposals.

V3 audit requires a signed state snapshot and the original signed worker and reviewer envelopes. If a pre-upgrade v3 run lacks this evidence, preserve its files and initialize a new run. Do not sign historical state retroactively. Pinned v1 and v2 runs retain their original progress, file-mode, and replay rules.
