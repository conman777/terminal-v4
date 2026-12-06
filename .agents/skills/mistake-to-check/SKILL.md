---
name: mistake-to-check
description: >-
  Use after fixing a repeatable bug, regression, or agent mistake. Converts the
  lesson into a deterministic mechanical check (lint rule, type constraint,
  module boundary, or automated test) instead of adding prose to AGENTS.md.
---

# Mistake to Check (Ratchet)

Turn every repeatable mistake into a machine-enforced check so future agents cannot repeat it. Prefer deterministic code over prose rules.

## Enforcement Priority (Strongest to Weakest)

1. **Type / API design:** Make the invalid state unrepresentable (strong types, safe wrapper functions, restricted visibility).
2. **Static lint rule:** Add a rule in `frontend/eslint.config.*` (`no-restricted-syntax`, `no-restricted-imports`) or a Rust/Clippy lint (`#[deny(...)]` / workspace lints).
3. **Automated regression test:** Add a fast unit or integration test that fails if the bad pattern returns.
4. **Prose rule (`AGENTS.md`):** Use only as a last resort when the judgment cannot be checked mechanically.

## Procedure

1. **Name the failure mode** in one sentence (what went wrong and why an agent could repeat it).
2. **Choose the highest layer** in the priority list above that can catch it automatically on every build/test run.
3. **Implement the check:**
   - Frontend JS/React: add an ESLint rule or Vitest regression test (`(cd frontend && npx vitest run ...)`).
   - Rust backend: add a type/visibility boundary, Clippy lint, or `cargo test --offline -p terminal-v4-api` test.
   - Cross-cutting repo guard: add a lightweight check script under `scripts/` wired into `package.json`.
4. **Prove the check catches the mistake:** Temporarily verify (or write a negative test) that the bad pattern fails the check, then confirm the fixed code passes cleanly.
5. **Report concisely:** State what mistake was ratcheted, where the deterministic check lives, and the exact command output proving it passes.
