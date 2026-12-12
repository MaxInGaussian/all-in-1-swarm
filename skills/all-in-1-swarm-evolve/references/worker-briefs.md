# Ticket handoff

Send proposers the eight-line workerBrief, workspaceSeed, editBudget, scoped public evidence and invariants. Follow the [worker protocol](../../all-in-1-swarm/references/worker-protocol.md). Never commit, write outside the frozen inventory, or share the coordinator key.

| Assignment | Deliverable |
|---|---|
| reflective_diff | Make one bounded parent-relative change. State the hypothesis and the endpoint gain you expect. |
| structural_rewrite | Try a different mechanism within scope and identify the affected units. |
| pareto_explore | Target the named deficit and preserve protected metrics. |
| combine | Inspect ancestor, both parents, union diagnostics and dependencies. Preserve verified advantages or transfer the mechanism across overlapping units. |
| research | Return a card containing technique, source URL, locator and hypothesis. No workspace edits. |
| critic | Return suspected_failure, unit, counterexample, confidence in millionths and recommended_test. Give the revision to the original proposer. |
| verifier | Send only the replay brief and read-only bundle to an independent seat. Require bundle-relative file:line evidence, replay receipt or counterexample for a hard veto. |

## Child CLI handoff

The coordinator writes a private JSON request outside all worker directories and invokes the assigned child only. Pin the assigned provider and model. Require current READY evidence from preflight.

| Child | Working directory and prompt | Permissions |
|---|---|---|
| Proposer | Set cwd to the absolute `workspaceSeed` and include the full `workerBrief` and scoped evidence. | Codex sandbox `workspace-write` or coding-bridge mode `edit` |
| Verifier | Call `verify-eval` for this seat. Use its `verifierCwd` and `brief` in a fresh session. Inspect `bundle/` at `evidenceDir` and the sibling `replay.json` at `receiptPath`. Never send workspaceSeed, proposer credentials or other votes. | Codex sandbox `read-only` or coding-bridge mode `readonly`. Return INCOMPLETE if either input is inaccessible. |

```sh
codex-bridge run --args-file "$request"
# For a coding-bridge assignment
coding-bridge run --args-file "$request"
```

The verifier returns an unsigned verdict and findings. The proposer returns unsigned results and evidence, including the workspace, hypothesis and Optimize predictedGain. Only the coordinator can sign. Keep supporting evidence separate from the signed response fields.

## Coordinator signing

The coordinator measures startMs, endMs and money and checks the worker identity. Use the current brief.operation after every revision. For Optimize add predictedGain to the signed response before evaluation. A predicted 0.025 normalized improvement is 25000, including when the raw metric decreases. If absent, the engine uses the arm's recent median gain with a practical-gain floor. For multiple research receipts replace researchReceipt with researchReceipts.

```js
import { responseHash, signDispatch } from "./evolve-engine/lib/verify.mjs";

const { operation, arm } = selection.brief;
const response = { workspace: selection.workspaceSeed, hypothesis, researchReceipt: null };
if (mode === "optimize") response.predictedGain = predictedGain;
const body = { operation, principal: arm.principal, model: arm.model,
  startMs, endMs, money, status: "ok", response: responseHash(response) };
const dispatchReceipt = { ...body, mac: signDispatch(coordinatorKey, body) };
const input = { requestId, ticket: selection.ticket.id, ...response, dispatchReceipt };
```

Pass input to submit using a private file or stdin. For research or critique hash exactly {card} or {critique} using the assigned operation and worker. For vote sign {ticket, bundle, planEpoch, seat, receipt, verdict, findings} using verify-eval's operation and reviewer. Never reuse a signature for a changed response.

## Scheduling and evidence

Use one role per ticket. For a single v2 proposer, register each ready role separately with the same model and principal. In fenced single-slot Evolve, the bandit balances reflective exploitation and structural or Pareto exploration across three ordinary non-repair tickets when both are affordable. Combine remains eligible across rounds. For multiple slots, run each selected assignment in its own workspace. Pass the assigned parent ID, intent, protected metrics, parent comparison, scope, lessons, research cards and distillation guidance. For repairs include the bundle and findings. Require the hypothesis to name the actual parent.

Pin Codex `reasoning_effort` to the assigned effort when specified. Route web queries through the coordinator and native `@web_searcher` (alias `@web-researcher`). Keep external proposers off the web. Return the frozen card and receipt through the assigned session. Include every settled receipt in order when signing `researchReceipts`.

For v2 with `config.evaluationPolicy`, prepare independent `verify-eval` replays in parallel for assigned seats. Give each seat only its own evidence. Commit votes in `expectedSeat` order. A failed replay blocks that seat. Discard outstanding results after a veto or epoch change. For v3, follow the engine's requested seat and collect blind votes even after an earlier veto when the engine requests them.
