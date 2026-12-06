# headlesscode v1.9.21

- Security & audit remediation (#206–#214, PR #215):
  - Enforced loopback Host/Origin checks, default-deny bearer auth on `/api/*` and
    `mcp-serve --http`, bounded JSON body size limits (`MAX_BODY_BYTES`), and strict
    workspace root allowlists for `/api/tool/execute`.
  - Validated `sessionId` / `taskId` against path traversal in checkpoint and event
    routes and rejected unsafe `checkpointDir` locations inside the workspace.
  - Hardened shell/worktree scripts against argument/path/JSON injection, routed
    GitHub App push tokens through `GIT_ASKPASS` instead of CLI args or `.git/config`,
    escaped HTML/SVG dashboard and codemap templates against XSS, removed hardcoded
    local dashboard UI paths, and forwarded `evidenceRequiredCompletion`, `tools`,
    and `skillRegistry` across `new_task` child sessions.
- Code-standards & architecture cleanup: 0 NEW check-standards / check-architecture
  findings (`npm test`: all 347 test files passed).

# headlesscode v1.9.20

- Operator resume flag (#201, PR #205): `orchestrate --retry-failed / --retry-group`
  re-spawns failed groups on the same worktree via the in-round continuation path;
  refuses done groups, missing/empty worktrees (override: `--force-retry`). 56 tests.
- Skill-warning UX (#170): `--quiet-skills` flag silences known-unusable skill warnings.
- Standards burn-down (#183): execution-provider test file within limits.
- Tier 3 gate root fix (#200, partial): harness-owned gate tools resolve against
  HARNESS_ROOT and bare-JS fixtures skip type/tests — the MODULE_NOT_FOUND crash is
  gone. e2e-phase4 stays red on baseline drift from the v1.9.19 mcp-prompts files;
  #200 remains open for the baseline-regen follow-up.

## Verification

- `npx tsc --noEmit` clean on merged master; targeted suites green: resume 56/56,
  review-gates 7/7, terminal chat 15/15 + runtime 4/4, execution-provider 5/5.
- Zero NEW check-standards/check-architecture findings in this round's touched files
  (remaining NEWs are pre-existing origin/master baseline drift).
# headlesscode v1.9.19

- MCP prompts parity (#193, PR #202): read-only `mcp_list_prompts` /
  `mcp_get_prompt` discovery tools ride the session hub lifecycle next to
  the resource tools — metadata first, full template only on explicit get,
  string-arg validation, 64K truncation, never spliced into the system
  prompt. `docs/mcp.md` supported list updated.
- Version-sync check (#190, PR #202): `npm run check-version` pins
  `package.json` as the source of truth against in-repo image pins, with a
  self-test and a release-step doc in `CONTRIBUTING.md`.
- Mock-LLM parent→child delegation test (#196) and UwUChat memory contract
  proof with fake fetch (#197, PR #203): 7/7 delegation + 6/6 contract
  tests green, docs-first contract in `docs/memory-uwuchat-contract.md`.
- Fleet skips, dashboard token warning, test tiers, terminal coverage
  (#180 #181 #182 #187, PR #204): shared skip probe, startup banner when
  `HEADLESSCODE_DASHBOARD_TOKEN` is unset (warning only, no gating change),
  documented Tier 0–4 testing, non-zero terminal coverage.

## Verification

- `npx tsc --noEmit` clean on merged master; targeted suites green:
  mcp-prompts 18/18, new-task 7/7, uwuchat-contract 6/6, dashboard server
  15/15, fleet-test-source 4/4, version-sync self-test pass.

# headlesscode v1.9.18

- Landed the RSI harness/test-edit bypass flags (owner-directed, #185):
  `--allow-harness-edits` / `--allow-test-edits` (plus env vars) narrow
  the mutation hard-protections for candidates, and
  `--auto-activate-harness` checks out the selected candidate on a clean
  tree. Secrets stay protected on every path; default runs stay fully
  locked down.
- Pinned the automatic-deploy readiness check with unit tests
  (`deployGateReady`: ready only when every group is done, none failed,
  reviews clean when enabled, QA passed when enabled).
- Fleet-dependent tests skip cleanly without the private test source
  (shared `shouldSkipFleetTest` probe); dashboard tests skip without the
  external Capsize UI bundle.

## Verification

- `npx tsc --noEmit` clean; full `npm test` green (340 files); new
  standards violations attributable to this change: zero.

# headlesscode v1.9.17

- Removed the human-approval deploy gate: `orchestrate --deploy` now runs
  the repo's `deploy-production.sh` automatically once all groups are done,
  reviews are clean, and QA passes. Path safety and the pre-run deployment
  summary are unchanged.
- Removed the orchestrator's mandatory review gate for multi-file rounds;
  workers self-verify and merge, with the reviewer mode still available
  opt-in.
- Dashboard `POST /api/session/start` is idempotent via an optional
  client-supplied key, supports per-session worktrees, serializes
  concurrent starts with a cooperative lock, and forwards a `model`
  selection to the session CLI.
- MCP client now supports resources (`mcp_list_resources`) alongside tool
  calls; prompts, OAuth, and per-tool approval remain unimplemented.
- `orchestrate`/`watch` accept `--execution-provider docker`, and `watch`
  gains an opt-in `--webhook-port` GitHub delivery listener.
- Fleet-dependent tests skip cleanly when the private test source is not
  staged, so `npm test` passes on a public checkout; dashboard tests skip
  when the external Capsize UI bundle is not built.
- Fixed `new_task` + `attempt_completion` in the same turn silently
  completing without delegating (the child now runs; the bundled
  completion is refused), and `tool-exec` disposing the executor before
  the tool settles (orphaning backgrounded commands).

## Verification

- `npx tsc --noEmit` clean; full `npm test` green (338 files, including
  the new skip paths); e2e phase 1 green (9/9).
- E2E phase-4 deploy sections green (standalone run, forwarded args,
  path-escape and missing-script refusals, orchestrate wiring). The
  round-based sections remain blocked by the pre-existing Tier 3 review
  gate incompatibility with dependency-free fixtures (filed as #200).

# headlesscode v1.9.2

- Selective tests use an installed `tsx` runner without a registry download.
- An opt-in post-edit read-only limit stops repeated exploration after a source
  edit while preserving the edit for review.
- The inference broker waits for admitted requests to settle during shutdown;
  workers and benchmarks capture their final billing receipt after shutdown.
- Streamed tool-name fragments are assembled instead of overwritten.

The final combined implementation passed typecheck, all 242 test files with
PostgreSQL and RustFS enabled (zero skips, no exclusions), and nine mock CLI
workflows. A contained Muse Contributor cloud run exercised the streaming CLI
and selective test runner; all seven requests settled and matched independent
OpenRouter generation billing. No local inference or GPU testing was performed.

# headlesscode v1.3.0

Released 2026-09-28.

## Recursive self-improvement

- Added an OpenShell-backed RSI worker fleet with PostgreSQL job state,
  resource admission, fenced leases, retries, and S3-compatible content-addressed
  artifacts. Candidate mutation and visible evaluation run in separate guests
  from sanitized snapshots.
- Added bounded adaptive candidate allocation, fixture-validated curriculum
  proposals with explicit promotion, adversarial review, and model-candidate
  provenance.
- Added a bounded QLoRA prototype with paired base/adapter evaluation. The
  AirunnerDesktop Ollama-compatible worker can serve the local Qwen GGUF for
  inference in RSI mutation. The GGUF is not supported as a QLoRA training
  checkpoint; no live adapter training has been validated.
- Documented local load-test results and the current limits: no live
  multi-host qualification, trusted hidden evaluator, or signed evaluator
  provenance.
- Updated vulnerable transitive dependencies; `npm audit` reports zero
  vulnerabilities.

## Verification

- `npm run typecheck`
- `npm test`
- `bash scripts/e2e/run.sh` (9 assertions passed)
- `python3 -m unittest discover -s scripts/rsi-training -p 'test_*.py'`
- OpenShell read-only checkpoint bind probe (read succeeded; write rejected by
  the guest filesystem)
- `git diff --check`

# headlesscode v1.2.2

Released 2026-09-28.

## NVIDIA OpenShell and security enhancements

- Added an NVIDIA OpenShell execution provider for orchestrated workers,
  planning, continuation, review, QA, and rework, plus a one-off
  `openshell-session` command. Each session runs from a disposable Git clone;
  the host worktree and harness control files are not mounted in the sandbox.
- Validate and import worker results only after sandbox deletion. Bundle checks
  enforce size, expected branch, ancestry, and unchanged host branch state.
- Added OpenShell setup guidance, a worker image, sample provider profile and
  policy, and lifecycle tests. A live OpenShell 0.1.2 gateway run completed a
  DeepSeek V4 Flash task through OpenRouter and imported its result.
- Hardened iteration-boundary callbacks and added a bounded synthetic monitor
  pilot. The pilot uses local scripted trajectories and does not establish
  real-model monitoring effectiveness.

OpenShell Landlock permissions are additive. The prior host-worktree mount was
removed after a live probe showed that nested read-only rules did not revoke
write access inherited from a writable parent. The current provider mounts a
disposable clone instead. NVIDIA Sentry, BlueField enforcement, hardware
telemetry, quarantine, and hardware-level containment are not configured.
Committed secrets remain readable through Git history in the clone; do not
commit credentials to a repository.

## Verification

- `npm run typecheck`
- `npm test` (151 test files passed; the optional 6 Chromium tests were run
  separately after installing Playwright Chromium)
- `npm test -- browser-action` (6 tests passed)
- `bash scripts/e2e/run.sh` (9 assertions passed)
- `bash -n scripts/run-worker.sh scripts/spawn-parallel-worktrees.sh scripts/stop-worker.sh`
- `git diff --check`

# headlesscode v1.2.1

Released 2026-09-21.

## Fixes

- Malformed `attempt_completion` results now fail closed as bounded session
  failures. Recursive child sessions return an honest failure to their parent
  instead of promoting malformed completion data into the next prompt.

## Verification

- `npm run typecheck`
- `npm test` (147 test files passed)
- `bash scripts/e2e/run.sh` (9 assertions passed)
- `git diff --check`

# headlesscode v1.2.0

Released 2026-09-20.

This release adds the first bounded recursive self-improvement workflow to
headlesscode. It lets a local worker propose focused harness changes while a
supervisor owns the evaluator, fitness calculation, archive, and selection
decision.

## Highlights

- Added `headlesscode improve` with dry-run planning, isolated candidate
  worktrees, regression/visible/hidden evaluation gates, Pareto-aware parent
  selection, checkpoints, resume support, and generation reports.
- Added local Qwen 3.5 9B support through the existing Ollama backend as the
  default worker path for the RSI loop.
- Added trajectory capture and export into SFT, preference, and failure
  datasets, with trusted-success filtering and a manifest hash.
- Added model-candidate, harness/model-combination, resource-tagged job, role,
  and curriculum proposal records so future training and supervision work has
  explicit provenance.
- Reworked the README for people evaluating or installing the project, with
  CI, npm, Node.js, and license badges plus an honest RSI roadmap.

## Verification

- `npm run typecheck`
- `npm test` (147 test files passed)
- `git diff --check`

## Known limitations

The current recursive self-improvement loop is deliberately bounded and does
not claim capabilities it does not yet have. Follow-up work is tracked in
GitHub issues for [OS-level sandboxing](https://github.com/Capsize-Games/headlesscode/issues/3),
[cryptographic evaluator integrity](https://github.com/Capsize-Games/headlesscode/issues/4),
[resource-aware scheduling](https://github.com/Capsize-Games/headlesscode/issues/5),
[adaptive multi-trajectory search](https://github.com/Capsize-Games/headlesscode/issues/6),
[curriculum validation](https://github.com/Capsize-Games/headlesscode/issues/7),
[adversarial and cross-model supervision](https://github.com/Capsize-Games/headlesscode/issues/8),
and a [real LoRA/QLoRA backend](https://github.com/Capsize-Games/headlesscode/issues/9).
