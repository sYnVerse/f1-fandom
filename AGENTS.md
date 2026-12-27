# AGENTS.md

## Overview & Stack

`f1-fandom` is a Cloudflare Worker application (`wrangler.toml`) that automates F1 Fandom wiki page management, using TypeScript 7, Vitest, and Playwright.

- `src/` — Worker routes, API clients, wikitext generators/sanitizers, cron sync, and Sentry integration.
- `scripts/` — Verification scripts (`verify-*.ts`, `run-unit-tests.ts`) and Sentry sourcemap upload.
- `tests/` — Vitest unit tests (`tests/unit/`) and Playwright E2E tests (`tests/e2e/`).
- Root `.py` files (`f1.py`, `f1_practice.py`, `pyergast.py`) are left outside JS/TS lint and format checks.

## Commands & Checks

Before committing, run `npm run fmt`, `npm run lint`, and the repo's typecheck/test commands (`npm run build`, `npm run test:vitest`, `npm run test:unit`).

CI (`.github/workflows/ci.yml`, Node 26) runs:

- `npm run lint` — `oxlint` (also `npm run lint:fix`).
- `npm run fmt:check` — `oxfmt --check` (run `npm run fmt` to format).
- `npm run build` — `tsc --noEmit`.
- `npm run test:vitest` — Vitest unit tests.
- `npm run test:unit` — Verification script runner (`tsx scripts/run-unit-tests.ts`).
- `npm run test:e2e` — Playwright E2E tests.

## Git & Repo Hygiene

- Keep LF (`\n`) line endings only; verify `git diff --check` is clean.
- Use Conventional Commit prefixes. Never push directly to `main` or merge PRs without authorization.
