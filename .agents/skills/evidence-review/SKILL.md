---
name: evidence-review
description: >-
  Use when reviewing a diff, branch, or pull request. Focuses on verification
  artifacts, concrete correctness/security risks, and newly added escape hatches
  rather than style nitpicks.
---

# Evidence Review

Review changes by inspecting proof first and hunting for silent escape hatches.

## Review Checklist

1. **Verification proof present?**
   - Did tests, build, and lint/type checks actually run after the last edit?
   - For UI or performance changes, is there runtime/measured evidence (screenshots, latency, bundle size, RSS/CPU)?
2. **Escape hatches introduced?** Scan the diff for:
   - `eslint-disable`, `@ts-ignore`, `#[allow(...)]`
   - Skipped or weakened tests (`.skip`, `#[ignore]`, trivial assertions)
   - Silent error swallowing (`catch {}`, `let _ = ...` on critical I/O)
   - Prose-only workarounds added instead of fixing the root cause or adding a real check
3. **Protected & high-risk boundaries:**
   - Confirm protected preview files were not modified without explicit approval.
   - Check error boundaries, async/race conditions, input validation, and state invalidation.
4. **Repeatability check:**
   - If the diff fixes a bug an agent could easily re-introduce, recommend ratcheting it with `mistake-to-check`.

## Output Format

Report concisely with `path:line` references:
- **Blocking issues / escape hatches** (if any)
- **Verification gaps** (what wasn't proven yet)
- **Verdict** (ready to merge vs. needs fixes)
