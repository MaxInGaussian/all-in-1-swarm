# Routing And Briefs

For ordinary edits assign disjoint branches or worktrees. Commit only when authorized. Record base and head SHAs and SHA-256 of git diff --no-ext-diff --no-textconv BASE HEAD --. Request coding_agent_review with target range, base_sha, head_sha, expected_diff_sha256 and require_complete true. Reject incomplete coverage. For uncommitted work review that working tree.

For engine tickets edit only declared inventory inside workspaceSeed. Never git commit, create a branch or leave extra artifacts there. Review only the immutable published bundle and replay receipt.

Complete text reviews automatically split at file boundaries into at most 16 parts of 80,000 bytes each. Check the returned digest, complete flag, file counts and every part's findings. For a binary change, oversized file, failed part or larger diff, review locally against the same pinned SHAs. Enumerate changes with `git diff --name-status BASE HEAD --`, inspect each changed file and hunk, verify binary changes with appropriate tools and record coverage against the digest. Keep the review incomplete if any evidence remains unchecked.
