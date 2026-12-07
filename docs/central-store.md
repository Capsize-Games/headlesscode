# Central project store & its protection

## What and where

`headlesscode` keeps all per-project, cross-session state (codebase-search
index, `mode-models.json`, `permissions.json`, project metadata), plus
checkpoints and the shared modes/rules, under ONE central directory:

```
~/.local/share/headlesscode/        (XDG data-dir convention)
  projects/<project-key>/           per-repo state (key derived from the repo's
                                    git-common-dir parent, so worktrees share it)
  checkpoints/                      shadow-git checkpoint store
  shared/                           modes.yaml + rules(-<mode>)/
  settings.json                     cross-project operational defaults
```

`$HEADLESSCODE_DATA_DIR` overrides the root (tests and scratch setups redirect
it; see [`src/project-store.ts`](../src/project-store.ts)). All path resolution
lives in `src/project-store.ts`, and the protection described below reuses that
resolver rather than duplicating it.

## Default-on protection against destructive commands

The command allow/deny system (`src/permissions/`) is deliberately opt-in:
with no `permissions.json`, an empty allow-list means "allow everything except
the deny-list". That works for general command policy, but the central store
is shared across every project on the machine, so a single misbehaving
workspace deleting it has a blast radius far beyond that workspace. This
happened in practice: a worker ran `rm -rf ~/.local/share/headlesscode` against
the live store three times as an ad-hoc verification step.

The protection (`src/permissions/store-protection.ts`, wired into
`checkCommand` in `src/permissions/commands.ts`) therefore:

- **Is always on:** it runs even with zero permissions configuration, ahead
  of and independent of the allow/deny lists. The empty-allow-list
  default-allow branch cannot bypass it.
- **Is not overridable** by a per-workspace `.headlesscode/permissions.json`
  or `--allowed-commands`: a config file a worker could write must never
  authorize deleting the shared store. (No override mechanism exists today; if
  a legitimate one is ever needed it must be a deliberate, harder-to-reach
  human action, not a worker-writable file.)
- **Only gates the `execute_command` tool.** The harness's own code paths
  (`headlesscode migrate`, index writes, project-metadata writes) never pass
  through `checkCommand` and are unaffected.
- **Is pattern-based, not a sandbox.** It catches recursive `rm` invocations
  (`rm -rf`, `rm -r`, `rm -fr`, `-R`, `--recursive`, in any flag order) whose
  resolved target is the store root, an ancestor of it, or a descendant of it
  (`rm -rf <store>/<subdir>`). Resolution handles `~`, `$VAR`/`${VAR}`,
  quoting, symlinks (`fs.realpathSync`), relative paths (anchored on the
  command's working directory and any leading `cd <dir> &&` chain), and a
  trailing `/*` glob. It is a speed bump against accidental recursive deletion,
  not a security boundary: a wrapper script, `python -c "shutil.rmtree(...)"`,
  `find ... -delete`, `command rm`, `sudo rm`, `cd` inside a subshell or via
  `pushd`, or a non-recursive `rm` of a single file inside the store are not
  blocked. See [`SECURITY.md`](../SECURITY.md#known-limitations-tracked-audit-findings)
  for the full limitation list.

## Production and multi-tenant picture

The docker provider (`src/cloud/docker-provider.ts`) mounts only two paths
into a session container: the target repo at `/workspace` (read-write) and the
harness checkout at `/harness:ro`. The host's `~/.local/share/headlesscode`
is not mounted. Two consequences:

1. **The incident is structurally impossible in the docker path.** A container
   has no filesystem path to the host's shared store to destroy in the first
   place. Containment already exists for what is mounted; the protection above
   covers local/direct-execution mode.
2. **The central-store feature does not function for docker-based sessions
   today**, because there is no shared mount for them to read from or write to.
   Adding a shared mount reintroduces the cross-tenant blast-radius risk the
   protection above addresses, while leaving it out means the feature does not
   work in containers. That trade-off remains open design work before any
   multi-tenant central-store rollout.
