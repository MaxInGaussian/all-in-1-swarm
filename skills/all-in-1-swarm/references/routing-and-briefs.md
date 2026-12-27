# Routing And Briefs

For ordinary edits assign disjoint branches or worktrees. Commit only when authorized. Record base and head SHAs and SHA-256 of git diff --no-ext-diff --no-textconv BASE HEAD --. Request a range review (`~/.local/bin/coding-bridge review` inside an isolated `/swarm` worker, or non-blocking MCP `coding_agent_start` with `action: "review"` from the coordinator) with `target: "range"`, `base_sha`, `head_sha`, `expected_diff_sha256`, and `require_complete: true`. Reject incomplete coverage. For uncommitted work review that working tree.

For engine tickets edit only declared inventory inside workspaceSeed. Never git commit, create a branch or leave extra artifacts there. Review only the immutable published bundle and replay receipt.

Complete text reviews automatically split at file boundaries into at most 16 parts of 80,000 bytes each. Check the returned digest, complete flag, file counts and every part's findings. For a binary change, oversized file, failed part or larger diff, review locally against the same pinned SHAs. Enumerate changes with `git diff --name-status BASE HEAD --`, inspect each changed file and hunk, verify binary changes with appropriate tools and record coverage against the digest. Keep the review incomplete if any evidence remains unchecked.

Prepared files and bytes measure how much evidence fits in the request. Only a successful reviewer response counts toward examined files and bytes. An unavailable provider, failed part or empty response leaves coverage incomplete. Recheck readiness, choose another eligible independent reviewer or use the local fallback above. Record which checks were local. Never claim an external review for prepared evidence.
