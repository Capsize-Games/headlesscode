# Checkpoints: shadow-git undo layer

HeadlessCode checkpoints snapshot the workspace into a hidden
**shadow git repository** (separate from any real git repo the workspace
happens to have), so a bad edit or a bad run can be reverted without
touching the user's own commits, branches, or index.

## Mechanism

A "checkpoint" is a commit in a shadow git repo whose `core.worktree` points
at the real workspace. Two things fall out of that:

- **It never interferes with the target repo's own git state.** The shadow
  repo has its own `.git`, its own commits, and its own branch; the target
  repo's `git status`, `git log`, and `git add` are unaffected.
- **Restoring a checkpoint reverts real files.** `restore` runs
  `git reset --hard <hash>` + `git clean -f -d -f` against the shadow repo,
  which checks that commit's file contents out onto the real workspace files
  because `core.worktree` points at the workspace.

`RepoPerTaskCheckpointService` and `ShadowCheckpointService` implement this
mechanism for non-interactive sessions. See the source inventory in
[ATTRIBUTION.md](../ATTRIBUTION.md).

### Storage location (always outside the workspace)

The shadow repo for a session lives at
`<checkpointDir>/tasks/<taskId>/checkpoints`, where `checkpointDir` defaults
to the central data store's **`~/.local/share/headlesscode/checkpoints`**
(see `src/project-store.ts`; the old `~/.headlesscode/checkpoints` is
migrated there once on first use, and `headlesscode migrate` runs the same
migration explicitly). It is **never** stored inside the workspace being
tracked, and `createCheckpointService` throws if `checkpointDir` resolves
inside `workspaceRoot`.

This is a deliberate deviation from a workspace-local
`<workspaceRoot>/.headlesscode/checkpoints` default. Two of the vendored
git operations only work correctly when the shadow dir is outside the
worktree they track:

- `stageAll()` (used by init/save/diff) runs `git add` with `cwd` set to the
  shadow dir itself. If the shadow dir is nested inside the workspace, the
  `.` pathspec resolves relative to that nested `cwd`, so it only matches the
  shadow dir's own (nearly empty) contents, never the rest of the workspace,
  and every checkpoint silently becomes an empty commit. This harness patches
  `stageAll` to use `git add -A` (which resolves against the repo root
  regardless of `cwd`) as defense in depth, but that alone does not make
  nesting safe (see the next point).
- `restore()` runs `git clean -f -d -f` against the workspace. If the shadow
  dir is nested inside the workspace, git considers the shadow dir untracked
  clutter (a git repo does not track its own `.git`) and **deletes it,
  including its own `.git` directory**, destroying the checkpoint history
  mid-restore.

Because the default checkpoint dir is global (under the user's home
directory) rather than per-target-repo, there is nothing to add to a target
repo's `.gitignore`. Unlike `.worktrees/` (see
[`docs/phase2-orchestration.md`](./phase2-orchestration.md)), checkpoint
storage never lives inside a repo you are working on. Each session's shadow
repo is namespaced by a random session id, so unrelated workspaces and
sessions never collide.

Override the location with `--checkpoint-dir <path>` (must also be outside
the workspace) if you want checkpoints somewhere other than the default, such
as a shared cache volume in a container.

## When checkpoints run

Checkpoints are **on by default** for a normal (edit-capable) session:

- A **baseline checkpoint** is saved before iteration 1.
- A checkpoint is saved **after every loop iteration that executed at least
  one tool call**. Granularity is per-turn, not per-file-write.

Checkpoints are **skipped entirely** for read-only sessions (the reviewer and
QA modes use executors with no `write_to_file` registered, so there is nothing
to checkpoint) and can be disabled explicitly with `--no-checkpoints`.

Checkpoint failures are always **non-fatal**: any error (git not installed, a
nested git repo detected in the workspace, or a save/restore failure) is logged
as a warning and disables checkpoints for the rest of that session without
failing the run.

## CLI usage

```
headlesscode checkpoints --workspace <path> list
headlesscode checkpoints --workspace <path> restore <hash>
headlesscode checkpoints --workspace <path> diff [<from-hash>] [<to-hash>]
```

Since each session gets its own random session id, a workspace can have
checkpoint history from multiple past runs. The CLI auto-detects the most
recently active session for `--workspace` (by scanning shadow repos under
`--checkpoint-dir`/the default for one whose `core.worktree` matches and
picking the newest); pass `--task-id <id>` to target a specific session.

```
headlesscode checkpoints --workspace /path/to/repo list
  a1b2c3d4e5f6  2026-07-31T10:00:00-06:00  Task: <id>, Time: 1753...
  ...

headlesscode checkpoints --workspace /path/to/repo restore a1b2c3d4e5f6
  Restored workspace to checkpoint a1b2c3d4e5f6
```

`restore` is destructive: any uncommitted changes made since that checkpoint
are lost (the shadow repo does a hard reset + clean). There is no "undo the
restore" beyond restoring to a later checkpoint if one exists.

## Session flags

| Flag | Effect |
| --- | --- |
| `--no-checkpoints` | Disable checkpoints for this session (edit-capable sessions only; read-only sessions never checkpoint regardless) |
| `--checkpoint-dir <path>` | Override the shadow-git storage root (default `~/.local/share/headlesscode/checkpoints`; must be outside the workspace) |

## Programmatic use

```ts
import { createCheckpointService } from "./src/checkpoints/service.js"

const service = createCheckpointService({ taskId: "my-task", workspaceRoot: "/path/to/repo" })
await service.init()
await service.save("before risky refactor")
// ... edits happen ...
await service.restore(hash) // reverts real files
const entries = await service.list() // oldest-first: { hash, date, message }
const changes = await service.diff({ from: hash }) // per-file before/after content
```

`service.ts` does not swallow errors; callers are expected to wrap calls in
try/catch and treat failures as non-fatal, just as `HeadlessSession`
does internally (see `src/engine/loop.ts`).
