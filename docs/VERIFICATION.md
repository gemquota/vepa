# VEPA verification baseline

Established 2026-12-30 (dev-stage batch C, cards 16/19/29 deduped).
No emergence, intelligence, or device-performance claim is made here;
those require repeatable experiments / physical Moto g57 testing,
neither of which this baseline performs.

## Identity / commands

- Canonical repo: `gemquota/vepa` (record `git rev-parse HEAD` per run).
- `npm run test:lifecycle` — lifecycle + seeded-PRNG tests, no install.
- `npm ci && npm test` — full vitest suite (needs install; not run in
  the batch-C milestone, so its result is unknown, not passing).
- `npm run build` — Vite build (needs install).

## Lifecycle contract

`src/core/lifecycle.js`: INITIALIZING -> READY -> RUNNING <-> PAUSED;
RUNNING/PAUSED/READY -> RESETTING -> RUNNING/READY/FAILED;
any -> FAILED -> RECOVERING -> READY/FAILED. Invalid transitions are
rejected and logged, never silently accepted. Current state is exposed
as `window.__vepaLifecycleState` and `sim:lifecycle` bus events; the
boot/restart seed as `window.__vepaSeed` (seed is still time-derived
per boot — reproducibility is per recorded seed, not across boots).
Chaos handlers draw from the seeded PRNG (`rng()`), not `Math.random()`.

## Known gaps (not verified)

- 390px / Moto g57 rendering and FPS: untested.
- Worker vs main-thread equivalence, SharedArrayBuffer fallback in a
  real browser: untested by this milestone.
- Zero counters in the UI vs `metricLabel()` unavailable state: the
  helper exists and is tested; HUD wiring is a follow-up.
