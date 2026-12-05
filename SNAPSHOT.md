# Source snapshot notes

This repository contains a sanitized source snapshot of Sonetto-d, exported from the private mainline baseline of 2026-12-01 (`codex/sonetto-first-party-h-baseline-20261201`) and published on 2026-12-06. The private mainline has continued to evolve since that baseline; this snapshot is a point-in-time public release of the core implementation, not a live mirror.

## Included

- `src/` — backend: assistant system (sessions, schedules, briefings, connectors) and development system (dispatch, executors, artifacts).
- `harness/` — plugin-based harness: plugins, runtime, verification, workbench, app-server.
- `team-system/` — specialized team templates and the team system.
- `web/` — web client.
- `test/` — test suite subset (see exclusions).
- `trial/png.mjs` — PNG fixture helper required by image tests.
- `scripts/build-connectors.mjs`, `licenses/`, `vendor/`, `THIRD_PARTY_NOTICES.md`, `PRODUCT-SPEC.md`, `GUIDE.md`, package manifests, and `.env.example` (keys only).

## Excluded

- Personal connectors and their tests/fixtures (QQ mail/IMAP operator pilots, Dida365, HMS push, phone/device operators, hub previews) — personal integrations, not part of the core system.
- Environment-bound tests that require full Linux Landlock enforcement (`executor`, `p1d-integration`, `product-integration`): the executor is fail-closed by design and refuses unconfined execution; these tests run on Landlock-capable hosts.
- Tests bound to the author's campus/personal fixtures (timetable, weather configuration, daily briefing classroom data) and Windows/live-service team-catalog tests.
- Internal handoffs, evidence bundles, reports, and operational documents.
- One live test-support harness file (`harness/app-server/test-support/compact-live-h.mjs`).

## Sanitization

- Absolute home paths replaced (`/home/user`, `C:\Users\user`).
- Server addresses replaced with documentation addresses (`203.0.113.0/24`); tailnet hostnames replaced with `sonetto.example.ts.net`.
- Personal email addresses replaced with `user@example.com`; test token-shaped strings replaced with placeholders.
- Public service hostnames (for example `imap.qq.com`) are retained as-is.
- The tree was rescanned after sanitization for credential-shaped strings, personal identifiers, server addresses, and home paths; no matches remain.

## Verification

- `pnpm install --frozen-lockfile` and `pnpm run build` (TypeScript for backend and web client) pass.
- Test suite (`pnpm test`, Node test runner, serial): 362 tests, 349 pass, 3 fail, 10 skipped (run 2026-12-06 on the snapshot host).
- Known failures at this baseline, kept visible rather than pruned:
  - `archive-input-validation`: a malformed restore snapshot is accepted (201) where the test expects rejection (400).
  - `life`: a temporary-relay assertion on persisted sessions.
  - `project-compaction-integration`: the compaction fixture does not reach its expected state in this environment.
  These are recorded as-is; the private mainline's later work is not reflected in this snapshot.

## Running

```bash
pnpm install --frozen-lockfile
pnpm run build
pnpm test
```

Copy `.env.example` to `.env` and set a model key, or run with the offline mock provider for local checks.
