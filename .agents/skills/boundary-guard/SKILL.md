---
name: boundary-guard
description: >-
  Use when designing or enforcing architectural boundaries, banning error-prone
  raw APIs (such as raw setInterval or unguarded useEffect), or protecting
  sensitive modules from accidental cross-layer imports.
---

# Boundary Guard

Make the easy path the safe path by enforcing architectural fences at lint or compile time instead of relying on developer memory.

## High-Value Boundaries in This Repo

- **Protected preview system:** Never modify `frontend/src/utils/previewUrl.js`, `frontend/src/contexts/PreviewContext.jsx`, `rust/crates/api/src/preview/`, or preview token handling in `rust/crates/api/src/auth.rs` without explicit user approval.
- **Polling hygiene:** Prefer `setVisibleInterval` (`frontend/src/utils/visibleInterval.js`) over raw `setInterval` in UI components/hooks so background tabs stay idle.
- **Async Tokio runtime:** Avoid synchronous `std::fs` walks, heavy regex loops, or blocking subprocesses directly on async Tokio handlers — use `tokio::task::spawn_blocking` or async `tokio::process::Command`.
- **Layer isolation:** Keep Tauri shell code (`desktop/tauri/`), Rust API (`rust/crates/api/`), and React UI (`frontend/src/`) cleanly separated through explicit HTTP/WS contracts.

## Procedure

1. **Identify the boundary or banned API** and its approved replacement wrapper.
2. **Audit existing violations** with targeted `grep` / `rg` before turning on a rule so you know the blast radius.
3. **Encode the fence statically:**
   - In `frontend/`: configure ESLint `no-restricted-imports` or `no-restricted-syntax` with a clear error message pointing to the approved wrapper.
   - In `rust/`: restrict module visibility (`pub(crate)` / private modules), encapsulate unsafe/low-level calls behind typed helpers, or add a targeted Clippy/test assertion.
4. **Verify:** Run `npm run lint` and/or `cargo check --offline -p terminal-v4-api --manifest-path rust/Cargo.toml` to confirm zero warnings and zero regressions.
