# Contributing to headlesscode

Thanks for contributing! This file covers how this repository is set up, how
to run the verification bar, and what a merge-ready change looks like.

## What this project is

HeadlessCode is a Node/TypeScript coding-agent harness with CLI and HTTP
interfaces, parallel workers, and bounded recursive self-improvement (RSI).
There is **no build step**: everything runs directly via `tsx`. Read the docs
in `docs/` before diving into a subsystem. Third-party source attribution is
recorded in `ATTRIBUTION.md`.

## Security first

This agent **executes arbitrary shell commands as the invoking user** — that
is its core function. Read [`SECURITY.md`](./SECURITY.md) before running it
unattended or pointing it at untrusted repositories, and never weaken the
permission layer without a very explicit reason. If you are adding a feature
that executes commands or reads secrets, think about the least-privilege
story as part of the design, not after.

## Setup

```bash
npm install          # tsx + typescript + deps; no build step needed
npm test             # full suite (see "Test conventions" below)
npm run typecheck    # npx tsc --noEmit
```

`node >= 22.19` is required (see `engines` in `package.json`).

**Optional: the `browser_action` tool's tests.** `src/tools/__tests__/browser-action.test.ts`
launches a real headless Chromium via Playwright. `npm install` only installs
the `playwright` npm package, not the browser binary itself — run
`npx playwright install chromium` once to enable those tests. Without it, the
suite detects the missing binary, prints a clear skip message, and exits 0
(this is treated as an environment gap, not a test failure — the rest of
`npm test` still runs and still gates your change).

## Test conventions

- **No test framework.** The project deliberately uses no jest/mocha/vitest.
  Tests are plain `.test.ts` files run directly via `tsx` with hand-rolled
  assertions, and the file ends with an `All N tests passed` trailer line.
  Look at any existing file under `src/*/__tests__/` for the exact style
  before writing a new one.
- **Discovery is automatic.** `npm test` runs `scripts/run-tests.mjs`, which
  globs every `*.test.ts` under `src/` (plus a short explicit list of
  non-test-suffixed check scripts) and runs them sequentially, fail-fast. A
  new test file needs **zero** edits outside the file itself — do not add it
  to `package.json` by hand.
- **Verification bar for any change to `src/`:**
  1. `npx tsc --noEmit` is clean (respect the strictness `tsconfig.json`
     actually configures — no `any`, `@ts-ignore`, or `!` escapes).
  2. `npm test` passes in full. A targeted run (`npm test -- <substring>` or
     `npx tsx <test-file>`) is fine while iterating, but the full suite is
     the gate.
- **Orchestrator / watcher / spawn / worker changes** also re-run the
  relevant suites under `scripts/e2e*/run.sh` — these exercise real
  spawn/watch/review flows against a local mock LLM server, not just
  unit-level logic.

## Testing

`npm test` is fail-fast over every `src/**/*.test.ts` file: the first
failure stops the run, so a red line early in the output can hide hundreds
of unrun files behind it. The tiers below already exist implicitly — this
table names them so a red run is diagnosable without guessing which
external dependency a failure needs.

| Tier | Command | Needs | Time | A failure means |
| --- | --- | --- | --- | --- |
| 0 — typecheck | `npx tsc --noEmit` | Nothing (no deps beyond `npm install`) | ~1 min | A real type error in `src/`; fix the code, never silence with `any` / `@ts-ignore` / `!`. |
| 1 — unit + fake tests | `npm test` (full) or `npm test -- <substring>` / `npx tsx <test-file>` while iterating | Nothing: no network, no key, no private source | Minutes (~~330 files, fail-fast) | A real regression — unless the line says `SKIP`, see below. |
| 2 — private Fleet integration | Same `npm test` run, files matching `fleet` / `repository-budget-v2` | Staged `FLEET_SECURITY_WATCH_TEST_ROOT` (private CI only, via `scripts/stage-fleet-test-source.mjs`) | Skips in seconds without it | `SKIP <label>: Fleet source not staged` + exit 0 = expected on a public checkout, not a failure. A hard error naming `operations/campaign_budget_bridge.py` = the env var is set but points nowhere usable (misconfiguration, not absence). |
| 3 — e2e shells | `bash scripts/e2e/run.sh` (Phase 1 CLI vs mock OpenRouter); `scripts/e2e-phase*/run.sh` for orchestrator / watcher / QA / deploy flows | `npm install` only; mock server is local, no key, no network | Minutes each | The harness/CLI contract broke end-to-end; Tier 1 passing + Tier 3 red points at spawn/watch/review wiring, not unit logic. |
| 4 — live / opt-in | Playwright browser tests inside `npm test` (`src/tools/__tests__/browser-action.test.ts`); GPU / Ollama / live-model runs | `npx playwright install chromium` for the browser tests (without it the file prints a `skip browser_action suite` line and exits 0); live runs need their own credentials/hardware | Varies | Browser file skipping = environment gap, not a regression. A live-model failure reproduces only with that backend/key — record which one in the issue. |

Notes:

- Tier 2 skip line is exact: `SKIP <label>: Fleet source not staged`.
  Match that wording when adding a new Fleet-dependent entry — use the
  shared `shouldSkipFleetTest(label)` probe in
  `src/campaigncontrol/__tests__/fleet-test-source.ts` and exit 0.
- Tier 4 browser skip line is exact: `skip browser_action suite:
  Chromium is not installed for Playwright`. Do not convert skips to
  failures to "make CI stricter" — the skips are the contract that lets a
  fresh public clone reach a green Tier 0+1 run.
- CI (`.github/workflows/ci.yml`) runs only on the private maintenance
  repo: typecheck, standards/architecture gates, full `npm test` (with the
  Fleet source staged and the Playwright browser installed), and
  `scripts/e2e/run.sh`. Public contributors get no CI signal — a green
  Tier 0+1 run plus clean Tier 2 skips is the merge-ready bar from a
  public checkout.

## Repository conventions

- **No new runtime dependencies without a real reason.** The project
  deliberately avoids frameworks and schema libraries for its own
  state/JSON handling (plain `node:fs`/`node:http`, loose JSON validation).
  Prefer the smallest dependency footprint that does the job; ask in the
  issue/PR if you think a dependency is genuinely warranted.
- **Non-fatal failure pattern for auxiliary subsystems.** Memory recording,
  checkpoint saving, and usage/cost recording all follow the same idiom:
  wrap in try/catch, log a warning via the session's logger, and never let a
  failure in an auxiliary subsystem abort or corrupt the coding session.
  Match that pattern when adding a new auxiliary write path.
- **Vendoring convention.** Third-party source lives under `src/vendor/`,
  with corresponding entries in `ATTRIBUTION.md`. Preserve its notices and
  record local changes in the vendor inventory. Compatibility shims satisfy
  editor API imports through relative paths; consult the inventory linked
  from `ATTRIBUTION.md` before adding a shim.
- **Comments are minimal.** Only when the WHY is genuinely non-obvious.
- **Docs vs. plans.** `docs/*.md` describes how a shipped subsystem works.
  `plans/*.md` are standalone work orders for an external agent to execute —
  each must be fully self-contained and must not reference internal-only
  planning artifacts.
- **Plan docs cite verified locations.** Every code reference in a
  `plans/*.md` doc must include the real file path AND line
  number/range (e.g. `src/checkpoints/cli.ts:12-30`), verified by actually
  reading or grepping the file at writing time — never recalled from memory.

## Working with issues

- This repo is developed primarily through **headless workers in parallel git
  worktrees** (see `scripts/spawn-parallel-worktrees.sh`). If you're
  submitting a PR the normal way, the same conventions apply: one logical
  change per commit, reference the issue number in the commit message and PR
  body.
- **Commit before you're done.** Real, working changes should be committed in
  logical units; a PR is a series of reviewed, individually sensible commits,
  not one giant diff.

## Release workflow

- `package.json`'s `version` is the single source of truth for release
  identity. `docker/Dockerfile` documents the image tag policy: images are
  published to `ghcr.io/capsize-games/headlesscode`, tagged with the exact
  `package.json` version plus a floating `latest` (versioned tag for
  reproducibility, `latest` for local experimentation only).
- Cut a release by pushing a `v<version>` tag whose version matches
  `package.json` exactly — `.github/workflows/publish.yml` requires the
  tag's `package.json` version to match the pushed `v*` tag. Do not retag or
  move an existing tag.
- `npm run check-version` verifies every tracked in-repo image/tag reference
  matches `package.json` (historical examples stay allow-listed with reasons
  in `scripts/check-version-sync.mjs`). It must pass before tagging.

## Code of conduct

All contributors and maintainers are expected to follow our
[Code of Conduct](./CODE_OF_CONDUCT.md). Be respectful, be constructive, and
assume good faith — this project is small and every contribution matters.
