# Phase 4 — Automatic deploy

`--deploy` runs the target repo's `deploy-production.sh` **automatically**
once the round passes. There is no human-approval step: the approval
prompt, token, and approval-file modes were removed, so invoking
`scripts/deploy-gate.sh` (directly or via `orchestrate --deploy`) means
deploying.

```text
workers done → review clean → QA pass → scripts/deploy-gate.sh → deploy-production.sh
```

## 1. Safety properties that remain

- **Readiness check first** — `deployGateReady` (in
  `src/orchestrator/cli.ts`) runs before anything else and refuses
  (`deploy SKIPPED`, exit 1) unless every group is `done`, none failed,
  every review is clean (when review is enabled) and every QA verdict is
  `pass` (when `--qa` was passed). A group that never passed QA blocks
  the deploy.
- **Path safety** — the deploy script path is resolved with `realpath -m`
  and both the lexical path and the collapsed realpath must be strictly
  inside the target repo root; anything else exits 2 before anything
  runs. Missing deploy script → clear error, exit 2, nothing runs.
- **Deployment summary** — what is being deployed is printed first, from
  (in priority order) a provided `--notes <file>`, or the
  `.worktrees/.orchestrator-state.json` batch summary (batch id +
  per-group status/review/QA), or a generic line.

## 2. Where the pieces live

- [`src/deploy/gate.ts`](../src/deploy/gate.ts) — `buildDeploySummary`
  (pure, unit-tested) plus its options type. The old approval decision
  (`decideApproval`/`evaluateApproval`) is gone.
- [`src/deploy/gate-cli.ts`](../src/deploy/gate-cli.ts) — a tiny CLI the
  bash wrapper calls to print the summary (`DEPLOY_SUMMARY_BEGIN/END`).
  Exit 0 on success, 2 on usage errors.
- [`scripts/deploy-gate.sh`](../scripts/deploy-gate.sh) — validates the
  repo + script path, prints the summary, then runs the deploy script
  with forwarded args (`DEPLOY_ARGS` env / `--deploy-args` plus anything
  after `--`). Exit codes: 0 = deploy script executed (its own exit
  code propagates — a failing deploy is a failing gate), 2 = usage /
  path-safety / missing-script error (nothing ran).

## 3. Usage

Standalone:

```bash
bash scripts/deploy-gate.sh ~/Projects/my-target-repo --batch round-2026-08-01
bash scripts/deploy-gate.sh ~/Projects/my-target-repo \
  --deploy-args "--local --deploy-only"
```

Env: `DEPLOY_ARGS`, `DEPLOY_SCRIPT` (relative to the repo root,
default `scripts/deploy-production.sh`).

## 4. Orchestrate `--deploy` flow

`headlesscode orchestrate --repo <path> --issue <n> ... --qa --deploy`:

1. Workers spawn, complete; each group is reviewed (clean) and QA'd
   (pass), both recorded in `.worktrees/.orchestrator-state.json`.
2. After the round, `deployGateReady` checks readiness as in §1. A
   group that never passed QA blocks the deploy.
3. If ready, orchestrate invokes `scripts/deploy-gate.sh`, which runs
   the repo's `deploy-production.sh` with the forwarded args.
4. Deploy script failure (non-zero exit) → orchestrate reports
   `deploy failed (exit N)` and returns 1.

Default behavior is unchanged without `--deploy`: no deploy step at all.

## 5. Tests

- Unit: `src/deploy/__tests__/gate.test.ts` — `buildDeploySummary`
  (notes file priority, state-file group summary, generic fallback,
  malformed state JSON falls back without throwing) — plus
  `src/orchestrator/__tests__/deploy-readiness.test.ts`, which pins the
  fail-closed readiness check (`deployGateReady`): ready only when every
  group is done, none failed, reviews clean (when enabled) and QA passed
  (when enabled).
- E2E: `scripts/e2e-phase4/run.sh` sections 8-9 — plain invocation runs
  the fake deploy with forwarded args; escaping deploy-script path →
  exit 2; missing script → exit 2; and the full `orchestrate --deploy`
  wiring (passing round invokes the fake deploy; a second run
  re-invokes it).
