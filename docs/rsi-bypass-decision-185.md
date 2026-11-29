# Decision record — RSI bypass analysis (#185)

Scope: owner/infra workstream E. No bypass is implemented or landed by this
record: the named helpers `buildProtectedPaths`,
`effectiveMutationHardProtections`, and `deploySelectedHarness` do **not**
exist in the inspected committed code (verified by scoped grep over
`src/rsi/` at base `0dccc11`), and the parent checkout's uncommitted RSI
bypass diff was explicitly excluded from this isolated checkout. Issue bodies
for #185 and #198 were not available here, so this record analyzes the
bypass shape implied by those names against committed controls only. If the
actual diff differs from that shape, this record's conditionals still apply:
any change that narrows a hard protection or auto-deploys selected code
must meet the Option A deltas before landing.

## 1. Committed baseline (all bodies opened and inspected)

- `src/rsi/config.ts` (full file): `DEFAULT_PROTECTED_PATHS` =
  `DEFAULT_PROTECTED_FILES` plus `src/rsi/`, `scripts/`, `**/*.test.ts`,
  `package.json`, `package-lock.json`, `.gitignore`, `scripts/eval-suite/`,
  `fixtures/rsi-curriculum/`, `fixtures/rsi-benchmark/`, `docker/`,
  `.dockerignore`, `.headlesscode/`, `.worktrees/`; every parsed run freezes
  `protectedPaths: [...DEFAULT_PROTECTED_PATHS]`. There is no builder
  helper: narrowing happens only by editing this literal.
- `src/rsi/sandbox.ts` (full file): `MUTATION_HARD_PROTECTIONS` adds
  `tests/`, `test/`, `fixtures/`, `**/*.spec.ts`, `docker/`,
  `.dockerignore`, `__rsi_benchmark_verifier__/` (among others), and
  `mutationSnapshotProtectedPathViolations` unions
  `DEFAULT_PROTECTED_FILES` + hard protections + caller patterns, so an
  empty or incomplete caller list cannot remove coverage. Pinned by
  `src/rsi/__tests__/sandbox.test.ts`
  (`testMutationSnapshotHardProtectionsCannotBeRemovedByConfiguration`,
  plus content/deletion/mode-change coverage).
- `src/rsi/openshell.ts` (inspected end to end): `alwaysOmit` excludes
  `src/rsi/`, `src/campaigncontrol/`, `scripts/eval-suite/`,
  `fixtures/rsi-benchmark/`, `__rsi_benchmark_verifier__/`, the operator
  policy, `.headlesscode/`, `.worktrees/`, `node_modules/` from **every**
  snapshot regardless of caller input; `shouldInclude` re-applies the hard
  union plus test-path and prefix rules for mutation snapshots; returned
  patches are re-checked on import (`applyCandidatePatch`,
  `applyFleetMutationPatch`: protected union, unsafe paths, symlinks,
  submodules, special files, forbidden Git metadata); `runSnapshot` refuses
  hidden-eval commands and evaluation commands touching
  `scripts/eval-suite`/`.headlesscode`; mutation guests run a boundary
  preflight asserting the absence of `src/rsi`, `scripts`, `fixtures`,
  `package.json`, `.headlesscode`, API keys, and tests before the worker
  starts. Failure modes are covered in `src/rsi/__tests__/openshell.test.ts`
  (`snapshot-mismatch` aborts before provider creation;
  `protected-package`, `fixture-escape`, verifier-guest teardown modes).
- `src/rsi/evaluator.ts` (full file): `evaluateCandidate` computes
  `protectedPathViolations(files, config.protectedPaths)` **before** any
  candidate-controlled command runs and returns a blocked summary without
  executing tests on violation. `src/rsi/__tests__/evaluator.test.ts`
  additionally pins refusal of supervisor-shell hidden-eval commands.
- `src/rsi/controller-candidates.ts` (full file): `validateCandidateParent`
  checks the **full base-to-parent tree diff** against the hard union, not
  just the child's own diff — this is the committed fix for the
  protected-path laundering finding in
  `docs/rsi-control-and-monitoring-direction.md` §2 finding 3.
- `src/rsi/worker-harness.ts` + `src/rsi/mutation-allowlist.ts` (full
  files): generation zero is always `fixed-control`
  (`/opt/headlesscode/src/cli.ts`); self-hosted guests execute only the
  selected parent's sanitized snapshot with a frozen image/harness/lock
  identity, and campaign-scoped mutations additionally require the raw-mode
  allowlist path check.
- Gates: `.github/workflows/ci.yml` runs `npx tsc --noEmit`, `npm test`,
  `npm run check-standards`, `npm run check-architecture`, full `npm test`,
  and `bash scripts/e2e/run.sh`; `scripts/rsi-gate.sh` adds the coverage
  floor. Live isolation evidence comes only from
  `npm run rsi:security-canary` per gateway.

## 2. Assumed bypass shape (conditional — diff not inspected)

By name, the bypass would (a) centralize protected-path computation in a
configurable `buildProtectedPaths`, (b) make the mutation hard set
reducible via `effectiveMutationHardProtections`, and (c) deploy a selected
candidate harness via `deploySelectedHarness`. Each leg reopens a closed
control: (a)/(b) undo the non-configurable union pinned by
`sandbox.test.ts`; (c) bypasses the fixed-control-first, frozen-identity,
parent-lineage admission chain above.

## 3. Options

| Dimension | Option A — land with added controls (NOT recommended) | Option B — revert / do not land (RECOMMENDED) |
| --- | --- | --- |
| Change | Bypass helpers land plus compensating checks | Bypass never lands; committed controls stand |
| Security posture | Reopens laundering/DAC-override surface; must re-prove every layer | Preserves defense in depth: snapshot omission, import rejection, pre-test refusal, lineage check |
| Evidence cost | Full delta list in §4, including live multi-gateway proof | Deletion + negative grep + standard gates |
| Residual risk | High: any missed call site that trusts the weakened helper silently narrows protection | None beyond already-accepted committed behavior |

## 4. Exact acceptance deltas

**Option B (accept to close #185):** (1) working tree contains none of the
three symbols — `grep -rn` over `src/rsi/` returns empty; (2)
`DEFAULT_PROTECTED_PATHS`, `MUTATION_HARD_PROTECTIONS`, `alwaysOmit`,
`shouldInclude`, import-time patch checks, pre-test refusal, and
`validateCandidateParent` byte-identical to base `0dccc11`; (3)
`npx tsc --noEmit` clean; (4) full `npm test` green, including
`sandbox.test.ts` (4 assertions), `evaluator.test.ts` (hidden-refusal),
`openshell.test.ts` snapshot/protected/fixture modes; (5)
`npm run rsi:security-canary` passes on the qualifying gateway;
(6) `npm run check-standards`, `npm run check-architecture`,
`scripts/e2e/run.sh` green per `ci.yml`. Test execution is deferred to the
final phase per workstream constraints — **no gate was run from this
workstream.**

**Option A (required before any landing, not met):** everything in Option
B **plus** (1) hard union provably non-reducible: empty-config test still
flags every `MUTATION_HARD_PROTECTIONS` entry; (2) `alwaysOmit` set
unchanged and covered by a guest-snapshot absence test per omitted root;
(3) returned-patch and staged-patch checks still reject protected,
symlink, submodule, unsafe-path, and metadata changes with named
violations; (4) eval-time refusal fires before any candidate command;
(5) full base-to-parent lineage check intact for every parent admission;
(6) harness deploy path keeps fixed-control generation zero, frozen
image/harness/lock digests, snapshot-tree binding, and boundary preflight;
(7) new tests for each newly configurable input, including hostile
inputs (empty list, overlapping globs, `..` segments, absolute paths);
(8) live `rsi:security-canary` pass **per gateway** plus a recorded
multi-gateway run per `docs/live-qualification.md` S2–S3; (9) explicit
owner sign-off on the residual surface. Absent all nine, the verdict stays
Option B.

## 5. Recommendation

**Option B: do not implement, do not land, revert any working-tree
carrying the bypass.** Rationale: the committed design deliberately makes
the security boundary non-configurable and checks it at four independent
points (snapshot build, patch import, pre-test gate, parent lineage); a
configurable helper collapses those into one trust point with no
compensating benefit stated in the available evidence. Reconsider only via
Option A with all nine deltas evidenced, owned outside the good-first-task
file set, and with gates executed in the final phase.

Constraints honored: no bypass code written; no cited file edited; the only
files created are this record and `docs/live-qualification.md`, both left
uncommitted and unpushed; no test, typecheck, coverage, standards, e2e, or
live gate was executed from this workstream.
