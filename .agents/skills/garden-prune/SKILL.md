---
name: garden-prune
description: >-
  Use when auditing a directory, component, or module for codebase hygiene,
  dead code, duplicated logic, stale/excuse comments, or anti-patterns that
  agents would otherwise copy into new code.
---

# Garden Prune

Agents copy whatever patterns already exist in the repository. Prune dead code, stale comments, and anti-patterns before scaling up new features.

## What to Hunt For

1. **Dead files & exports:** Components, hooks, utilities, or Rust helpers with zero surviving production or test references.
2. **Permission-slip comments:** Comments justifying hacks, stale TODOs, or narrating obvious code (keep only critical invariants and non-obvious "why" caveats).
3. **Duplicate patterns & unmemoized hot paths:** Copy-pasted helpers, inline closures breaking `React.memo`, unmemoized list transforms, or N+1 DB/subprocess loops.
4. **Tracked scratch/build artifacts:** Generated logs, snapshots, or compiled binaries accidentally tracked in git.

## Procedure

1. **Scope the audit** to a specific directory or feature area.
2. **Prove zero references before deleting:** Check all on-disk files (including untracked files, tests, build configs, scripts, and Tauri/Rust references) — never guess from a partial search.
3. **Keep deletions surgical and verifiable:** Remove dead weight without altering active product behavior or touching protected preview files.
4. **Verify after pruning:**
   - Run relevant unit/integration tests.
   - Run `npm run frontend:build` and/or `cargo check --offline -p terminal-v4-api --manifest-path rust/Cargo.toml`.
   - Report exact files and lines removed (`git diff --numstat`) and verification results.
