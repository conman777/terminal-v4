---
name: verify-with-evidence
description: >-
  Use before handing back any UI, runtime, or performance change. Verifies the
  change against the real running app and attaches concrete evidence (test
  output, zero console/network errors, screenshots, or measured timings).
---

# Verify With Evidence

Never claim a UI or runtime change works from static code inspection alone. Produce verifiable proof before handing work back.

## Procedure

1. **Run the narrowest automated checks first:**
   - Frontend unit tests: `(cd frontend && npx vitest run <relevant tests> --reporter=dot)`
   - Frontend production build: `npm run frontend:build`
   - Rust tests/check: `cargo test --offline -p terminal-v4-api --manifest-path rust/Cargo.toml <filter>`
2. **Verify against the real runtime when behavior or visuals changed:**
   - Confirm the server is serving the newly built assets (check `/api/health` and asset hash/status).
   - Exercise the exact user flow at both desktop and mobile widths when UI is affected.
   - Check browser console and network responses for **zero** uncaught errors or unexpected 4xx/5xx responses.
   - For visual or layout changes, capture Before/After screenshots (or inspect via browser tools when requested).
   - For performance changes, record concrete before/after numbers (bundle KB, RSS MB, latency ms, or test duration).
3. **Report evidence, not assurances:**
   - List every check actually run with pass/fail counts and measured numbers.
   - Explicitly call out anything you could **not** verify (e.g., real iPhone Safari, untestable external service).
