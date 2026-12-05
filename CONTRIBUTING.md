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
