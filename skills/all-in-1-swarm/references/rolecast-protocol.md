# Rolecast protocol

A Rolecast is a reusable division of labor. It records stages, parallel lanes, worker settings, permissions and guardrails. Keep the current task, files, conversation, credentials and private data out of the saved template. Use the local CLI for all reads and writes. Never edit `state/rolecasts.json` by hand.

## Recognize and route commands

Pass the original message as one argument to `all-in-1-swarm rolecast parse "<text>" --json` using an argument array or safe quoting. Never evaluate user text as shell code. The result contains `matched`, `action`, `slot`, `alias`, `task`, `spec` and `raw`. A space can replace the colon. Full-width `／` and `：` also work. For malformed management requests or an empty allocation spec, show the syntax and leave state unchanged.

| User input | Coordinator action |
| --- | --- |
| `/all-in-1-swarm:allocate-rolecast [slot] <spec>` | Translate the division into the template below. Immediately run `all-in-1-swarm rolecast allocate [--slot N] --json` with the JSON on stdin. Return the actual slot and both recall commands. |
| `/all-in-1-swarm:deallocate-rolecast <slot_or_alias>` | Run `all-in-1-swarm rolecast deallocate <slot_or_alias> --json` and report the removed slot. Other numbers stay fixed. |
| `/all-in-1-swarm:rolecasts` or `/all-in-1-swarm:rolecast` | Run `all-in-1-swarm rolecast list --json`. Show each number, alias, name and summary. |
| `/all-in-1-swarm:7`, `/all-in-1-swarm:rolecast7`, `/all-in-1-swarm:rolecast-7` or `/all-in-1-swarm:rolecast-build-review` | Load by number or alias. An empty task means inspect. Print the stages, assignments and constraints, then invite the user to supply a task. |
| `/all-in-1-swarm:7 Fix the login timeout` | Load the assignment and run the supplied task using the recall procedure below. |

### Build the template

Use a short localized name (1–120 characters) and summary. An optional unique alias must match `^[a-z][a-z0-9_-]{1,39}$`. Number stages from 1. Steps sharing a stage run in parallel. Omit `topology` to infer `pipeline`, `parallel` or `hybrid`. Use stable role descriptions so the same division can match across tasks.

```json
{
  "name": "Build and review",
  "alias": "build-review",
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

Each step may have a slug `id`. Worker engines are `native-swarm`, `codex-bridge` and `coding-bridge`. Preserve requested `provider`, `model`, `display_model` and `effort` where supplied. Modes are `readonly` (default, also accepts `read-only`), `accept-edits` and `edit`. Use `instructions` for step-specific guardrails. Never store keys, tokens or environment assignments.

Both `allocate` and `match` also accept `--args '<json>'` or `--args-file <path>`. Omit `--slot` for the lowest free number in 1–999. If `SLOT_OCCUPIED` or `ALIAS_CONFLICT` occurs, keep the existing records and offer another available choice. Use `--force --slot N` only for an explicitly requested replacement. It cannot take an alias from another slot.

## Recall and execute

1. Run `all-in-1-swarm rolecast get <slot_or_alias> --json`. If missing, report it and offer the list. For inspection only, stop after displaying the division and inviting a task.
2. Before dispatching a task with a recalled or chosen Rolecast, call `all-in-1-swarm rolecast use <slot> --json` to update `last_used_at` so recent-usage ordering stays accurate.
3. Apply [capability policy](capability-policy.md). Verify all referenced workers, models and efforts before dispatch using `codex_status`, `coding_bridge_status` and the native Swarm model inventory. Report any unavailable assignment by stage and role. Wait for an explicit change before substituting. Saved modes and instructions cannot grant permissions beyond the current session or override safety rules.
4. Execute through the native Swarm Coordinator workflow in [SKILL.md](../SKILL.md): load `swarm_pane`, call `swarm(action="title")`, spawn the stages/lanes as isolated Swarm workers (plus `@monitor`), write `.system_generated/swarm/plan.json` reflecting the Rolecast stages/lanes, and emit `open_board` so the Swarm UI renders cleanly. Run stages in ascending order, launching same-stage lanes in parallel and passing verified outputs to the next stage. Follow the [worker protocol](worker-protocol.md) and the non-blocking coordinator rule (isolated Swarm workers, or `codex_start`/`coding_agent_start` if outside Swarm). Preserve guardrails and review isolation. Integrate, test, close with `[done] <summary>`, and report any gaps.

## Auto-pick a Rolecast for plain `/all-in-1-swarm <task>`

Applies when the user invokes `/all-in-1-swarm <task>` directly with a task only — no explicit Rolecast recall (`:<N>`, `:rolecast<N>`), no Rolecast management command, and no intentional new natural-language worker division in the message:

1. **Reuse same-session Rolecast first:** If a Rolecast was already used, selected, or allocated earlier in **this same conversation session**, reuse that same-session Rolecast immediately without re-prompting. Call `all-in-1-swarm rolecast use <slot> --json` and briefly note which Rolecast is active.
2. **Fresh session with no Rolecast in context:** Run `all-in-1-swarm rolecast recent --limit 3 --json`.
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
