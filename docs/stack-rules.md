# Stack-specific instructions (stack rules)

HeadlessCode runs against any target codebase; it is not npm/TypeScript-specific.
Different stacks have materially different conventions, footguns, and
verification tooling, so per-stack guidance is keyed by the stack a target
project actually uses instead of being stuffed into the generic prompt
template (which would either bloat every session with irrelevant instructions
or give wrong advice to projects that do not use that stack).

This doc covers the detection and splicing mechanism. The shipped per-stack
guidance files live under `shared/stacks/<stack>/rules.md` (currently
`cpp`, `fastapi`, `javascript`, `postgresql`, `python`, `react`, and
`typescript`).

## How it works

On every system-prompt build (`buildSystemPrompt` in `src/engine/prompt.ts`):

1. `detectStacks(workspaceRoot)` (`src/engine/stacks.ts`) figures out which
   stacks the target project uses. Detection is cheap and filesystem-only; a
   project can match multiple stacks at once (e.g. a FastAPI + React +
   PostgreSQL repo matches all three).
2. `loadStackRules(workspaceRoot)` reads each detected stack's `rules.md`
   (global central tier first, then project-local) and concatenates them in
   alphabetical stack order, so prompt content is reproducible across runs.
3. Only when at least one detected stack has non-empty rules content is a
   clearly delimited `STACK-SPECIFIC INSTRUCTIONS` section appended to the
   system prompt. A project matching zero stacks, or stacks without a
   `rules.md` file, produces a prompt identical to one without stack rules.

## Storage conventions

Two tiers, using the same additive precedence shape as global and project rules
(`~/.roo/rules/` and `<project>/.roo/rules/`, both labeled with their source
path in the prompt):

| Tier | Path |
| ---- | ---- |
| Central (global, ships with headlesscode) | `<store>/shared/stacks/<stack>/rules.md`, where `<store>` is `projectStoreRoot()` (`~/.local/share/headlesscode` by default; `$HEADLESSCODE_DATA_DIR` overrides it, like every other central-store consumer) |
| Project-local (optional override/addition) | `<workspaceRoot>/.roo/rules-stack-<stack>/rules.md` |

**Repo source for the central tier.** The canonical copy lives in this repo at
`shared/stacks/<stack>/rules.md`, and is installed into the per-machine central
store by `scripts/sync-shared-rules.sh` (which syncs the whole shipped `shared/`
tree, covering both stacks and generic `rules-code` rules) and invoked by
`scripts/install-cli.sh`. The script installs to the same root the engine reads:
`getCentralStackRulesDir()` in `src/engine/stacks.ts` resolves through
`projectStoreRoot()`, so a `$HEADLESSCODE_DATA_DIR` override is honored on both
sides. A missing file is never an error, matching the missing-file handling for
`mode-models.json` and `.roomodes` (zero config means zero behavior change).

### Shipping the central content

The central tier is a shipped set, not a user-created one. The canonical copy
lives in the repo at `shared/stacks/<stack>/rules.md` (mirroring the runtime
layout) and reaches the central store two ways:

- **Local install** (`scripts/install-cli.sh`, via `scripts/sync-shared-rules.sh`):
  syncs the repo's `shared/` tree (per-stack `rules.md` plus generic
  `rules-code` rules) into the central store. Syncing is idempotent (it only
  adds or overwrites files under that tree and never deletes). Re-run after
  `git pull` to pick up content changes.
- **Docker image** (`docker/Dockerfile` + `docker/entrypoint.sh`): the image
  copies `shared/`, and the entrypoint seeds it into the container's `$HOME`
  at every start (the central store lives on the `/data` volume, which
  shadows image content).

Both paths resolve the destination the same way the runtime reads it:
`getCentralStackRulesDir()` (`src/engine/stacks.ts`) is store-root-derived
via `projectStoreRoot()` (`src/project-store.ts`), which honors
`$HEADLESSCODE_DATA_DIR`. Shipped content therefore lands at
`$HEADLESSCODE_DATA_DIR/shared/stacks/` when the override is set, or
`~/.local/share/headlesscode/shared/stacks/` otherwise. Verify both sides
agree before trusting a custom install script.

A project-local `.roo/rules-stack-<stack>/rules.md` in a target repo is never
touched by either path; that tier remains purely user-owned.

## Detection heuristics

| Stack | Signal |
| ----- | ------ |
| `typescript` | `tsconfig.json` present, or any project `*.ts`/`*.tsx` file |
| `javascript` | `package.json` present |
| `python` | `pyproject.toml` / `requirements*.txt` / `setup.py` present, or any project `*.py` file |
| `react` | `react` in `package.json` `dependencies` |
| `fastapi` | `fastapi` in `pyproject.toml` / `requirements*.txt` |
| `postgresql` | a postgres driver (`psycopg`, `psycopg2`, `asyncpg`) in Python deps, OR a `postgres`-image service in `docker-compose*.yml` / `compose*.yml`, OR a `migrations/`/`alembic`-style directory |
| `cpp` | `CMakeLists.txt` present, or any project `*.cpp`/`*.hpp`/`*.cc`/`*.hh` file |

"Project file" means git-tracked files (via `git ls-files
--cached --others --exclude-standard`, so `.gitignore` is honored) when the
workspace is a git repo; otherwise a bounded recursive walk that skips the
usual heavy directories (`node_modules`, `.git`, `dist`, `build`, `vendor`,
`.venv`, etc.).

## Zero-config guarantee

`loadStackRules` first checks whether any rules source exists (the central
stacks directory or a project-local `.roo/rules-stack-*` directory). If
neither exists, detection is skipped and no prompt change happens, so
sessions without stack rules see identical prompts.

## Testing

`src/engine/__tests__/stacks.test.ts` covers `detectStacks` against fixture
trees for each of the 7 stacks (including multi-stack and git-tracked
projects), `loadStackRules` precedence and ordering, and `buildSystemPrompt`
splice gating. `src/engine/__tests__/stack-rules-content.test.ts` and
`src/stack-rules-content.test.ts` verify the shipped `shared/stacks/*/rules.md`
content.
