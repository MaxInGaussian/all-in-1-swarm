# Worker dispatch briefs

Fill brace-delimited fields from the engine's current reply. Use only the providers and models verified ready in the current preflight. Collect the bridge thread or session handle, real dispatch timing and expense, and the worker response privately. Use board messages for progress and handoff pointers.

The coordinator signs each submitted worker response using `responseHash` and `signDispatch` from `evolve-engine/lib/verify.mjs`. The envelope includes `operation`, `principal`, `model`, `startMs`, `endMs`, `money`, `status`, `response`, and `mac`. Sign the exact payload documented for the command. The signing key, raw state directory, other seats' votes, and private holdout data stay out of worker prompts and board posts. A provider failure should be recorded using its actual `invalid` or `infra` status.

## Bridge dispatch

Child Swarm workers must never call `call_mcp_tool`. For an external-backed proposer or combiner, invoke the assigned provider and model through the local bridge CLI using `run_command` with `WaitMsBeforeAsync: 10000` and `NotificationTimeoutSeconds: 86400`. Leave CLI execution unlimited. If a notification window expires, check the original command handle and keep waiting while it runs. Evaluator subprocesses follow the frozen runner budget. Pass JSON on stdin with a quoted heredoc. JSON-encode the filled prompt so quotes and newlines survive intact.

```sh
~/.local/bin/codex-bridge run <<'EOF'
{"cwd":"{workspaceSeed}","model":"{model}","reasoning_effort":"{reasoningEffort}","sandbox":"workspace-write","prompt":"{filled worker brief}"}
EOF

~/.local/bin/coding-bridge run <<'EOF'
{"provider":"{provider}","cwd":"{workspaceSeed}","model":"{model}","mode":"edit","prompt":"{filled worker brief}"}
EOF
```

For Codex proposers, pin `"reasoning_effort"` explicitly (for example `"high"` in single-proposer high-effort runs) and omit the field only when using the provider default. In every external prompt, forbid web search inside Codex or `coding-bridge`. If any proposer needs external references mid-task, have it post a targeted request to `@web_searcher` (alias `@web-researcher`) on the Swarm board with its ticket ID and query; the Coordinator runs `all-in-1-swarm-evolve request-research`, dispatches `@web_searcher`, settles the card with `record-research`, and hands the frozen card + receipt back to the proposer via `codex-bridge reply` / `coding-bridge reply`.

## Proposers (single-model multi-role or heterogeneous multi-slot)

- **Single-proposer multi-role mode (`config.profile.slots === 1`)**: Register one strong proposer principal/model across all four search roles (`reflective_diff`, `structural_rewrite`, `pareto_explore`, `combine`) so each role gets its own discounted-UCB arm ID via `armId({ provider, model, role })`. When `config.evaluationPolicy` is enabled in `evolve` mode, the engine enforces a deterministic role cadence (at least one exploration and at least one reflective exploitation in every three ordinary non-repair tickets, while preserving stagnation incumbent exploitation and eligible `combine` tickets). Dispatch via `select` immediately after each `close-round` with no multi-slot wait.
- **Heterogeneous multi-slot mode (`config.profile.slots > 1`)**: The Coordinator can call `select-batch` (or `select` with `parallel: true`) to allocate multiple concurrent tickets in the same round—each with its own isolated `workspaceSeed`, cross-family proposer diversity, and independent `submit` / `verify-eval` / `vote` lifecycle.

Use one role variant per engine ticket. Give the worker `brief.parentId`, `brief.intent`, `brief.editBudget`, `brief.protectedMetrics`, `brief.endpointIncumbent`, `brief.parentComparison`, `brief.scope`, deduplicated `brief.publicEvidence`, `brief.lessons`, any `brief.researchCards`, and any `brief.distillGuidance`. For a repair, include `brief.repair.findings` and `brief.repair.bundle`. The assigned workspace is seeded from the selected parent or approved union, so every hypothesis must state the exact `parentId` it builds on (never claim another artifact as parent), and a repair must reimplement the intended change while addressing the hard findings.

```text
You are proposer {principal} using {provider}/{model} for ticket {ticket}.
Your write root is {workspaceSeed}. Use it as cwd for every tool call.
Goal, intent, and target coordinate: {goal}, intent={intent}, target={target}.
Exact parentId and endpointIncumbent: parent={parentId}, incumbent={endpointIncumbent}.
Protected sibling metric(s) (avoid regressing): {protectedMetrics}.
Parent-relative edit budget: {editBudget} (and cumulative baseline patch <= 96,000 UTF-8 bytes).
Parents and scope: {parents}, {scope}. Respect these invariants: {invariants}.
Compact parent comparison (largest gain/loss): {parentComparison}.
Deduplicated public evidence and lessons: {publicEvidence}, {lessons}.
Anti-bloat distill guidance (if flagged): {distillGuidance}.
Assigned role: {role-specific instruction below}.
Research hypothesis or hard repair findings, if supplied: {researchOrRepair}.
Edit only the assigned units. For exploit tickets, make localized parent-relative diffs within editBudget (oversized or multi-unit rewrites are rejected pre-eval as PARENT_UNIT_LIMIT / PARENT_DIFF_LIMIT).
Preserve protected bytes and the pinned evaluator.
Return the workspace path, one falsifiable hypothesis naming parent={parentId}, intended units, target metric, and protected metric, plus verification notes.
If you need external references or literature mid-task, do NOT search the web yourself—post `@web_searcher [research] ticket={ticket} query="<focused search question>"` on the board and pause until `@coordinator` / `@web_searcher` returns the pinned research card (`#seq` + `researchReceipt`).
Use any supplied frozen research receipt(s) when reporting the result.
```

- **`reflective_diff`** (`exploit`) — Use one public failure, ASI trace, or `parentComparison` regression to make a localized, testable change within `editBudget` (default <= 2 units and <= 8,192 parent-relative patch bytes). When `distillRecommended` is true, consolidate or prune bloated text/code rather than appending more clauses.
- **`structural_rewrite`** (`explore`) — Explore a different structure inside the allowed units. Explain how it preserves the frozen interfaces, protects sibling metrics, and what the evaluator should observe.
- **`pareto_explore`** (`explore`) — Target the selected weak coordinate (or endpoint/floor fallback when gaps tie at 0) and name the trade-off most likely to affect another coordinate or floor.

## Native `@web-researcher` (alias `@web_searcher`)

Dispatch whenever either:
1. `select` / `select-batch` returns a pre-scheduled `researchTask`, **OR**
2. **Any** active proposer posts a research request on the board (the Coordinator calls `all-in-1-swarm-evolve request-research` for that ticket, up to 3 cards per ticket, works in both `evolve` and `optimize` modes whenever a native `research` arm is ready).

Use native Antigravity `search_web` or browser tools within the user's scope. Research may draw on supplied sources when network lookup is unavailable or prohibited. Supplied sources still need a credential-free `http://` or `https://` URL. If the task has no acceptable source URL, omit the `research` arm from preflight and set `config.profile.research` to `false`. The Coordinator records each card via `record-research` (passing `operation` when multiple cards exist on the same ticket) and hands the frozen `researchReceipt` + card back to the proposer before `submit`. Every pending research dispatch on a ticket must be settled before submitting the proposal.

```text
You are the native research worker for operation {operation}, ticket {ticket}.
Investigate one technique relevant to the public bottleneck {bottleneck}.
Use authorized sources only. Work read-only. Keep private inputs out of queries.
Return a JSON object with exactly four nonempty strings:
{"technique":"…","source":"https://…","locator":"section or stable anchor","hypothesis":"testable change and expected effect"}
Use an HTTP(S) source without embedded credentials and keep the card at or below 4096 UTF-8 bytes.
Give @coordinator the source locator and the card through the assigned handoff.
```

## `@combiner`

Take the identity from `brief.arm`. For a repair, pass `brief.repair.findings` and `brief.repair.bundle`. External-backed combiners must follow [Bridge dispatch](#bridge-dispatch), use the exact `workspaceSeed` as `cwd`, and keep web search in native `@web-researcher`. Child Swarm combiners must never call `call_mcp_tool`.

```text
You are combine proposer {principal} using {provider}/{model} for ticket {ticket}.
Your write root and cwd are {workspaceSeed}.
Goal and target coordinate: {goal}, {target}.
The engine seeded the approved union of {parents} from ancestor {ancestor}.
Review the declared units {scope} and invariants {invariants}.
Public evidence and lessons: {publicEvidence}, {lessons}.
For a repair, reimplement the intended change from the seeded union and address {brief.repair.findings} from {brief.repair.bundle}.
Preserve the compatible parts of both parents and adjust their integration only within the permitted units.
The engine rejects a snapshot identical to either parent as ANCESTOR_NO_OP.
A repair identical to the rejected artifact is REPAIR_IDENTICAL.
Keep the patch against the frozen baseline within config.limits.diffBytes, which can be at most 96,000 UTF-8 bytes.
Describe the combined hypothesis and the public checks that would expose an interaction failure.
Return the exact workspaceSeed path, a falsifiable hypothesis of at most 4,096 UTF-8 bytes, and verification notes to @coordinator.
```

## Shell verifier, Stage 0

```text
You run the engine replay for ticket {ticket}, bundle {bundle}, planEpoch {planEpoch}, seat {seat}.
Take {bundle} from the engine's submission result and match it to the published manifest.json content_sha256 for this ticket.
Call all-in-1-swarm-evolve verify-eval with the chosen repo, state directory, run, and requestId.
Pass the exact replay identity with {bundle} as the bundle field. The engine validates the manifest and member hashes and reconstructs a fresh mkdtemp workspace.
Return passed, reason, receipt, receiptPath, evidenceDir, operation, reviewer, and brief to @coordinator.
Keep the original bundle immutable. Leave private state and hidden release data inside the engine boundary.
```

Use a trusted shell or coordinator for this call. The engine removes its temporary replay workspaces. Reuse the same request ID when retrying the same operation. A failed replay blocks further votes for its seat. When `config.evaluationPolicy` is enabled, `verify-eval` may prepare independent replays for multiple assigned seats in parallel outside `writer.lock` (each seat still receives its own isolated `evidenceDir` and `replay.json`), while `vote` commits strictly in seat order (`expectedSeat`) and a hard `VETO` or refreshed `planEpoch` immediately fences out uncommitted later-seat work.

## Read-only external or native verifier panel, Stage 1 onward

Use the engine's assigned reviewer and `brief` with `evidenceDir` and `receiptPath`. Carry forward the Stage 0 `{bundle}` pin from the published `manifest.json`'s `content_sha256`. Give native reviewers read-only access to the evidence and replay receipt. For external reviewers, use the [bridge CLI heredocs](#bridge-dispatch) with the assigned reviewer model and `sandbox: "read-only"` for Codex or `mode: "readonly"` for `coding-bridge`.

Set the bridge `cwd` to `path.dirname(evidenceDir)`, the isolated `evidence-<bundle>-<receipt>` directory. It contains both `bundle/` (`evidenceDir`) and `replay.json` (`receiptPath`). Using `evidenceDir` as `cwd` places the receipt outside the read-only sandbox. Do not use `codex-bridge review` or `coding-bridge review`. Those commands require a Git repository, and the evidence directory has no Git metadata.

Keep the full UTF-8 prompt strictly below 4,000 bytes. Leave the patch in its evidence file, which the engine caps at 96,000 bytes. The trusted engine checks bundle member byte lengths and SHA-256 digests and verifies the replay receipt's SHA-256 before exporting the evidence. Record `INCOMPLETE` only when required evidence files or fields are missing or unreadable.

```text
You are {reviewer} in a fresh session for ticket {ticket}, bundle {bundle}, planEpoch {planEpoch}, seat {seat}.
Follow the engine review brief for this seat.
Read {evidenceDir}/manifest.json and check manifest.content_sha256 === {bundle}.
Confirm every file listed in manifest.members is present and readable. Inspect diff.patch, eval.json, and any asi/ and files/ members.
Read {receiptPath} and match its bundle, ticket, planEpoch, and seat to the assigned values. Confirm passed: true. If a shell hash tool is available in this session, compare each member's SHA-256 with manifest.members and the receipt's SHA-256 with {receipt}. Check the frozen scope and hard invariants.
Seat 0 focuses on correctness. Seat 1 focuses on scope and evidence integrity.
Seat 2, if assigned, focuses on trade-offs and claimed improvement.
Return only {"verdict":"PASS|VETO|INCOMPLETE","findings":[{"kind":"hard|advisory|missing","rule":null,"unit":null,"evidence":[],"statement":"…","remedy":"…"}]}.
For a hard finding, use a frozen rule ID and pin evidence to the replay receipt, a file:line, or a counterexample.
Use advisory findings for style or speculation and INCOMPLETE for missing evidence.
Send the verdict privately to @coordinator and keep this review independent.
```

The coordinator binds the verdict to the replay's `receipt` and identity. Sign the `vote` payload using the `operation` for that exact seat and retry. A valid hard veto closes review of that bundle and may trigger the single bounded repair. Every admitted bundle needs `PASS` from each seat in its current plan.

## `@monitor`

```text
You monitor Swarm progress for run {runId}. Load swarm_monitor when available.
Read the board and engine status for stalls or a missing handoff. Check the original command handle before reporting a quiet generation as stalled.
Notify @coordinator with the run, ticket, last completed step, and blocker.
Keep the run read-only and leave dispatch, adjudication, and apply to the coordinator.
Go dormant after a final [done] handoff.
```
