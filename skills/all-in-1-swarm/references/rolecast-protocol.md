# Rolecast protocol

A Rolecast is a reusable division of labor. It records stages, parallel lanes, worker settings, permissions and guardrails. Keep the current task, files, conversation, credentials and private data out of the saved template. Use the local CLI for all reads and writes. Never edit `state/rolecasts.json` by hand.

## Recognize and route commands

Pass the original message as one argument to `all-in-1-swarm rolecast parse "<text>" --json` using an argument array or safe quoting. Never evaluate user text as shell code. The result contains `matched`, `scope` (`"swarm"`, `"evolve"`, or `"optimize"`), `action`, `slot`, `alias`, `task`, `spec` and `raw`. Optional spaces around `:` (such as `/all-in-1-swarm :list-rolecast` or `/all-in-1-swarm :2 <task>` from Antigravity slash autocomplete) and spaces replacing the colon (for `evolve` / `optimize`, bare numeric slots require a colon such as `:evolve:2` or `:evolve :2`, or use `:evolve rolecast2` / `:evolve --rolecast 2`) are accepted seamlessly. Full-width `／` and `：` and legacy `/all-in-1-swarm-evolve:...` / `/all-in-1-swarm-optimize:...` prefixes also work. For malformed management requests or an empty allocation spec, show the syntax and leave state unchanged.

| User input | Coordinator action |
| --- | --- |
| `/all-in-1-swarm:allocate-rolecast [slot] <spec>` *(or `:evolve:allocate-rolecast`, `:optimize:allocate-rolecast`)* | Translate the division into the template below (`scope`: `"swarm"`, `"evolve"`, `"optimize"`, or `"all"`). Immediately run `all-in-1-swarm rolecast allocate [--slot N] [--scope <scope>] --json` with the JSON on stdin. Return the actual slot and recall commands for that scope. |
| `/all-in-1-swarm:list-rolecast` *(aliases `:list-rolecasts`, `:rolecasts`, `:rolecast`; scoped `:evolve:list-rolecast`, `:optimize:list-rolecast`)* | Run `all-in-1-swarm rolecast list [--scope <scope>] --json` (omit `--scope` for top-level `:list-rolecast` so every occupied slot is shown) + `next-slot --json`. Show occupied slots, summaries, and next free slot, then offer interactive inspection/editing (see below). |
| `/all-in-1-swarm:edit-rolecast [slot_or_alias] [changes]` *(or `:evolve:edit-rolecast`, `:optimize:edit-rolecast`)* | Load the target Rolecast (`rolecast get`), apply requested changes via `all-in-1-swarm rolecast edit <slot_or_alias> [--slot N] [--scope <scope>] --json` (or prompt interactively if slot or changes were omitted), and report the before/after summary. |
| `/all-in-1-swarm:deallocate-rolecast <slot_or_alias>` *(or `:evolve:deallocate-rolecast`, `:optimize:deallocate-rolecast`)* | Run `all-in-1-swarm rolecast deallocate <slot_or_alias> --json` and report the removed slot. Other numbers stay fixed. |
| `/all-in-1-swarm:7`, `:rolecast7`, `:rolecast-build-review` *(or `:evolve:7`, `:optimize:7`, `--rolecast 7`)* with no task/goal | Load by number or alias. An empty task/goal means inspect. Print the stages, assignments, optional `profile`, and constraints, then invite the user to supply a task or goal (or edit it). |
| `/all-in-1-swarm:7 <task>` *(or `:evolve:7 <goal>`, `:optimize:7 <goal>`, `--rolecast 7 <goal>`)* | Load the assignment and execute using the Swarm or Evolve/Optimize recall procedure below. |

### Build the template

Use a short localized name (1–120 characters) and summary. An optional unique alias must match `^[a-z][a-z0-9_-]{1,39}$`. Set optional `scope` to `"swarm"` (default), `"evolve"`, `"optimize"`, or `"all"` (shared across all three modes; slots `1..999` share one global numbering table so numbers stay memorable and never collide). Number stages from 1. Steps sharing a stage run in parallel. Omit `topology` to infer `pipeline`, `parallel` or `hybrid`. Use stable role descriptions so the same division can match across tasks.

For `evolve` / `optimize` Rolecasts, you may also include an optional top-level `profile` (`slots`: `1..16`, `research_mode`: `"auto" | "on-demand"`, `verifier_seats`: `1..8`) and per-step `focus_metric` (for `pareto_explore` arms).

```json
{
  "name": "Build and review",
  "alias": "build-review",
  "scope": "swarm",
  "language": "en",
  "summary": "Codex implements, then Claude reviews for blockers.",
  "steps": [
    {
      "stage": 1, "role": "Implementer", "task": "Implement and test the requested change",
      "worker": { "engine": "codex-bridge", "effort": "high" },
      "mode": "edit"
    },
    {
      "stage": 2, "role": "Reviewer", "task": "Review the implementation",
      "worker": { "engine": "coding-bridge", "provider": "claude" },
      "mode": "readonly", "instructions": "Approve unless a blocking bug remains."
    }
  ]
}
```

Each step may have a slug `id` and optional `focus_metric` (<= 80 chars). Worker engines are `native-swarm`, `codex-bridge` and `coding-bridge`. Preserve requested `provider`, `model`, `display_model` and `effort` where supplied. Modes are `readonly` (default, also accepts `read-only`), `accept-edits` and `edit`. Use `instructions` for step-specific guardrails. Never store keys, tokens, run IDs, repository paths, baselines, evaluator rubrics, or credentials.

Both `allocate`, `edit`, and `match` also accept `--args '<json>'`, `--args-file <path>`, and `--scope swarm|evolve|optimize|all`. Omit `--slot` on `allocate` for the lowest free number in 1–999. If `SLOT_OCCUPIED`, `ALIAS_CONFLICT`, or `ROLECAST_SCOPE_MISMATCH` occurs, keep existing records intact and offer another valid choice. Use `--force --slot N` only for an explicitly requested overwrite or slot move. It cannot take an alias from another slot.

## List occupied slots & interactively edit saved Rolecasts

Handles `/all-in-1-swarm:list-rolecast` (and `:list-rolecasts`, `:rolecasts`, `:evolve:list-rolecast`, `:optimize:list-rolecast`) plus `/all-in-1-swarm:edit-rolecast [slot_or_alias] [changes]` without starting a Swarm session or reserving an Evolve run ID:

1. **Show slot occupancy (`:list-rolecast`):**
   - Top-level `/all-in-1-swarm:list-rolecast` runs `all-in-1-swarm rolecast list --json` (no `--scope` filter, so **all** occupied slots across `swarm`, `evolve`, `optimize`, and `all` are displayed) plus `all-in-1-swarm rolecast next-slot --json`.
   - Scoped `:evolve:list-rolecast` or `:optimize:list-rolecast` runs `all-in-1-swarm rolecast list --scope <mode> --json` plus `next-slot --json`.
   - Render a clean table in the user's language showing occupied count, next free slot `#k`, and for every saved Rolecast: `#slot`, `alias`, `scope`, `name`, `topology`, stage/worker chain (with models/efforts and key guardrails), and `last_used_at`.
2. **Offer immediate editing right after listing** (when at least 1 Rolecast exists):
   - **Interactive Antigravity desktop (`ask_question` available):** ask a single localized question letting the user select a saved Rolecast to inspect/edit (include up to 3–4 slots directly as options, e.g. `Edit / inspect #<slot> <name>`, plus a `Done (view only)` option and `Allocate a new Rolecast`; users can also type any other slot or alias in `Other`).
   - **Feishu IM / headless (never call `ask_question`):** append a concise localized footer showing `/all-in-1-swarm:edit-rolecast <N|alias> <changes>` and `/all-in-1-swarm:deallocate-rolecast <N|alias>`.
3. **Edit a saved Rolecast (`:edit-rolecast` or after selecting a slot from `:list-rolecast`):**
   - If the slot/alias is omitted (bare `:edit-rolecast`), run step 1 first so the user can choose which slot to edit.
   - Load the current entry via `all-in-1-swarm rolecast get <slot_or_alias> --json`. If no inline `<changes>` were given, display its full current definition (slot, alias, scope, name, summary, optional `profile`, and every stage/lane with role, task, engine/provider/model/effort, mode, instructions, `focus_metric`) and ask what the user wants to modify.
   - Translate the user's requested edits into a partial JSON patch containing only changed fields (passing `null` for `alias`, `language`, `profile`, or `topology` clears/re-infers that optional field; changing `steps` without specifying `topology` automatically re-infers `topology`). Never inject secrets or task-specific files.
   - Persist atomically via `all-in-1-swarm rolecast edit <slot_or_alias> [--slot <newSlot>] [--scope <scope>] --json` (preserves `created_at` and `last_used_at`; pass `--force` only if the user explicitly confirms overwriting an occupied destination slot).
   - Report a concise before → after diff summary and the recall command(s) for the updated slot and scope.

## Recall and execute

1. Run `all-in-1-swarm rolecast get <slot_or_alias> --json`. If missing, report it and offer the list. For inspection only, stop after displaying the division and inviting a task.
2. Before dispatching a task with a recalled or chosen Rolecast, call `all-in-1-swarm rolecast use <slot> --json` to update `last_used_at` so recent-usage ordering stays accurate.
3. Apply [capability policy](capability-policy.md). Verify all referenced workers, models and efforts before dispatch using `codex_status`, `coding_bridge_status` and the native Swarm model inventory. Report any unavailable assignment by stage and role. Wait for an explicit change before substituting. Saved modes and instructions cannot grant permissions beyond the current session or override safety rules.
4. Execute through the native Swarm Coordinator workflow in [SKILL.md](../SKILL.md): load `swarm_pane`, call `swarm(action="title")`, spawn the stages/lanes as isolated Swarm workers (plus `@monitor`), write `.system_generated/swarm/plan.json` reflecting the Rolecast stages/lanes, and emit `open_board` so the Swarm UI renders cleanly. Because native `/swarm` workers do **not** receive MCP tools (`codex_run` / `coding_agent_run`), every brief for a `codex-bridge` or `coding-bridge` Rolecast step MUST instruct the worker to invoke `~/.local/bin/codex-bridge` (mapping `mode` → `sandbox: "read-only"|"workspace-write"` and `effort` → `reasoning_effort`) or `~/.local/bin/coding-bridge` (`provider`, `mode`, `effort`) via `run_command` (stdin JSON or `--args-file`) — never MCP tool names, and never allowing the lightweight shell model to substitute for the assigned external model. Run stages in ascending order, launching same-stage lanes in parallel and passing verified outputs to the next stage. Follow the [worker protocol](worker-protocol.md) and the non-blocking coordinator rule (isolated Swarm workers, or `codex_start`/`coding_agent_start` if outside Swarm). Preserve guardrails and review isolation. Integrate, test, close with `[done] <summary>`, and report any gaps.

## Auto-pick a Rolecast for plain `/all-in-1-swarm <task>`

Applies when the user invokes `/all-in-1-swarm <task>` directly with a task only — no explicit Rolecast recall (`:<N>`, `:rolecast<N>`), no Rolecast management command, and no intentional new natural-language worker division in the message:

1. **Reuse same-session Rolecast first:** If a Rolecast was already used, selected, or allocated earlier in **this same conversation session**, reuse that same-session Rolecast immediately without re-prompting. Call `all-in-1-swarm rolecast use <slot> --json` and briefly note which Rolecast is active.
2. **Fresh session with no Rolecast in context:** Run `all-in-1-swarm rolecast recent --scope swarm --limit 3 --json`.
   - If `total === 0` (no saved Rolecasts exist yet), do not prompt — proceed directly with normal automatic Swarm routing.
   - If `total >= 1` on **interactive Antigravity desktop** (`ask_question` available): ask a single question in the **exact language of the user's task** asking which Rolecast division to use:
     - Option 1: `(Recommended) #<slot> <name> — <short summary>` (the **most recently used** Rolecast from `recent[0]`)
     - Options 2–3: up to 2 next most recently used Rolecasts from `recent[1..2]` (only include entries that exist; never exceed the top 3 recent Rolecasts)
     - Final option: localized auto-route choice (e.g., `自动路由（不使用 Rolecast）` / `Auto-route automatically (no Rolecast)`)
     - After the user picks a Rolecast, call `all-in-1-swarm rolecast use <slot> --json` and run the task under that Rolecast. If they pick auto-route, proceed with automatic routing. If they write a new custom division in `Other`, execute it and offer to save it afterward per the section below.
   - If `total >= 1` on **Feishu IM, headless sessions, or when `ask_question` is unavailable**: never call `ask_question`. Default cleanly to the most recently used Rolecast (`recent[0]`), call `all-in-1-swarm rolecast use <slot> --json`, and note at the start of the response which Rolecast was applied (plus `/all-in-1-swarm:<N>` / `/all-in-1-swarm:rolecasts` to switch).

## Offer to save an intentional division

Trigger only when the user intentionally assigns models or workers to at least two roles or stages in natural language. Skip generic tasks with automatic routing, unchanged recalls, explicit management commands and requests to use a division only once. A user-directed modification to a recalled division can qualify as a new template.

1. If a task accompanies the division, execute it first under the same readiness and dispatch rules. Never interrupt work to ask about saving. If only a division was given, summarize it without inventing a task.
2. Feed the reusable steps array or an object containing `steps` to `all-in-1-swarm rolecast match --json`. A match uses the normalized step signature. On `matched: true`, skip the offer and optionally mention the existing `/all-in-1-swarm:<k>`. Otherwise use `next_slot` as the proposed number. Refresh with `all-in-1-swarm rolecast next-slot --json` if needed. A null slot means all slots are taken. Report that and leave them intact.
3. Match the language of the user's input throughout the summary, prompt, options and task placeholders, including languages other than English or Chinese. Show stages, parallel lanes, models, effort and key guardrails, the proposed number **#n**, and both copyable commands `/all-in-1-swarm:<n> <task>` and `/all-in-1-swarm:rolecast<n> <task>`. Substitute the actual number.

### Interactive Antigravity desktop

When `ask_question` is available in an interactive desktop session, put the summary, slot and both commands in the question. Localize these three choices.

1. (Recommended) Save as Rolecast #7 (next time use `/all-in-1-swarm:7`)
2. Save under a different slot number or alias
3. Use for this task only (do not save)

### Headless, Feishu IM or no question tool

Never call `ask_question` here, even if exposed. Append a brief localized offer at the end of the final response and finish the turn. Persist **only after explicit follow-up confirmation** of that offer. Silence, an unrelated task or an ambiguous answer grants no permission.

> Codex implemented with high effort, then Claude reviewed for blockers only. Save this as Rolecast #7? Reply “save”, choose another number or alias, or skip. Next time use `/all-in-1-swarm:7 <task>` or `/all-in-1-swarm:rolecast7 <task>`.

> Codex 以高推理强度实现，随后 Claude 只审查阻塞性缺陷。要保存为 Rolecast #7 吗？可回复“保存”、指定其他编号或别名，或跳过。下次可用 `/all-in-1-swarm:7 <任务>` 或 `/all-in-1-swarm:rolecast7 <任务>`。

After confirmation, allocate the agreed number with `--slot N` and include any chosen alias in the template. If the user chose to change the number or alias without specifying it, collect that detail first. An offer reserves no slot. On a conflict, obtain a new choice without forcing an overwrite. Confirm success with the actual number and both recall forms.

## Evolve & Optimize Rolecasts (`scope: "evolve" | "optimize" | "all"`)

Scored discovery (`/all-in-1-swarm:evolve` / `/all-in-1-swarm-evolve`) and focused refinement (`/all-in-1-swarm:optimize` / `/all-in-1-swarm-optimize`) support the exact same numbered Rolecast memory, MRU top-3 auto-picker, same-session reuse, and language-matched auto-save UX, scoped to each mode (`--scope evolve` or `--scope optimize`; entries with `scope: "all"` match all modes).

### Evolve / Optimize Rolecast template example

Store only the reusable worker division (proposer arms, optional native researcher, blind verifier panel, and `profile` defaults). Never store run goals, repo paths, baseline commits, evaluator rubrics, sealed holdouts, budgets, or billing credentials.

```json
{
  "name": "Codex + Neon evolve, Claude blind verifier",
  "alias": "evolve-core",
  "scope": "evolve",
  "language": "en",
  "summary": "Codex handles structural rewrites & diffs, Neon runs research/recombination, Claude blind-verifies.",
  "profile": { "slots": 2, "research_mode": "on-demand", "verifier_seats": 1 },
  "steps": [
    {
      "stage": 1, "role": "structural_rewrite", "task": "Propose high-leverage architectural improvements",
      "worker": { "engine": "codex-bridge", "effort": "high" },
      "mode": "edit", "instructions": "Respect mutable units and invariants."
    },
    {
      "stage": 1, "role": "reflective_diff", "task": "Propose targeted surgical edits from failure evidence",
      "worker": { "engine": "codex-bridge", "effort": "high" },
      "mode": "edit"
    },
    {
      "stage": 1, "role": "research", "task": "Ground-truth web/docs research on demand",
      "worker": { "engine": "native-swarm", "display_model": "Gemini 4 Neon (High)" },
      "mode": "readonly"
    },
    {
      "stage": 2, "role": "verifier", "task": "Independent blind verification vote",
      "worker": { "engine": "coding-bridge", "provider": "claude-oauth" },
      "mode": "readonly", "instructions": "Flag invariant or regression blockers only."
    }
  ]
}
```

### Scoped recall and binding into `init`

1. Run `all-in-1-swarm rolecast get <slot_or_alias> --scope <evolve|optimize> --json`.
   - If `ROLECAST_SCOPE_MISMATCH`: inspect via `all-in-1-swarm rolecast get <slot_or_alias> --json`, explain that Rolecast `#<slot>` is scoped to `<entry.scope>`, and ask whether to adapt its worker division for `<mode>` (optionally saving a new `<mode>`/`all` Rolecast) or choose another slot.
   - If `ROLECAST_NOT_FOUND`: report it and show `all-in-1-swarm rolecast list --scope <mode> --json`.
   - If no goal was supplied, display the roster, `profile`, and constraints, and stop without starting an interview or reserving a run ID.
2. Call `all-in-1-swarm rolecast use <slot> --json` to update MRU ordering.
3. **Mandatory fresh live preflight:** Run `codex_status`, `coding_bridge_status(verify_new: true)`, and `swarm(action="models")` fresh. Verify every recalled arm and verifier seat is `READY`, and verify blind verifier seats remain family/principal-isolated from proposers per `algorithm-spec.md`. Never silently substitute an unready worker; report gaps by role and wait for explicit adjustment.
4. **Pre-populate interview & `init` payload:** Map Stage 1 proposer/researcher steps onto `preflight.arms[]` (carrying `focus_metric` and `effort`), map verifier/reviewer seats onto `preflight.reviewers[]`, and map `profile` (`slots`, `research_mode`, `verifier_seats`) onto `config.profile` and reviewer seat count. Still complete the full Socratic ambiguity gate (`A <= 0.20`, `E <= 0.25`) for goal, baseline, scope, evaluator, invariants, and budget.
5. **Respect frozen run contracts:** Existing-run subcommands (`status`, `log`, `report`, `why`, `budget`, `stop`, `resume`, `apply`) NEVER trigger Rolecast selection or mutate a frozen run's roster; switching Rolecast starts a new run.

### Auto-pick for plain `/all-in-1-swarm:evolve <goal>` / `/all-in-1-swarm:optimize <goal>`

Applies only when starting a **new** run with a goal, with no explicit Rolecast recall (`:<N>`, `:rolecast<N>`, `--rolecast <ref>`) and no intentional new natural-language worker division in the message:

1. **Reuse same-session Rolecast first:** If a Rolecast compatible with `<mode>` (`scope === mode || scope === "all"`) was already used, selected, or allocated earlier in this same conversation session, reuse it automatically (`all-in-1-swarm rolecast use <slot> --json`) without re-asking.
2. **Fresh session:** Run `all-in-1-swarm rolecast recent --scope <evolve|optimize> --limit 3 --json`.
   - If `total === 0`: proceed directly into the Socratic interview with normal automatic worker selection (do NOT suggest unrelated `swarm`-only Rolecasts).
   - If `total >= 1` on **interactive Antigravity desktop** (`ask_question` available): ask a single question in the user's input language before starting the Socratic interview — Option 1 `(Recommended)` is `recent[0]` (most recently used for this mode), Options 2–3 are `recent[1..2]`, plus a final auto-assign option. Call `all-in-1-swarm rolecast use <slot> --json` when selected.
   - If `total >= 1` on **Feishu IM / headless**: never call `ask_question`. Default to `recent[0]`, call `all-in-1-swarm rolecast use <slot> --json`, and state at the top of the batched interview which Rolecast roster was applied and how to override it.

### Offer to save intentional Evolve / Optimize worker divisions

Trigger when the user intentionally specifies models or providers for at least two Evolve/Optimize roles (e.g. proposer arm(s) plus blind verifier seat(s), or multiple proposer arms) in natural language — either in the launch prompt or during the interview — and did not invoke an unchanged Rolecast or mark it one-off.

1. Never interrupt an active round or candidate dispatch. Run `all-in-1-swarm rolecast match --scope <mode> --json` (passing `{ steps, profile }`) once the run reaches its final report (or immediately if the user only defined a division with no goal).
2. On `matched: true`, skip the offer and optionally note the existing `/all-in-1-swarm:<mode>:<k>`.
3. Otherwise present the summarized arm/verifier roster, `profile`, proposed slot **#n**, and copyable recall commands `/all-in-1-swarm:<mode>:<n> <goal>` and `/all-in-1-swarm:<mode>:rolecast<n> <goal>` in the **user's input language** (interactive desktop: single `ask_question` with Save `#n` / Change slot, alias, or `all` scope / Do not save; Feishu or headless: append text offer and save only after explicit follow-up confirmation).
