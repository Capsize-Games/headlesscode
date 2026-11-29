#!/usr/bin/env bash
# deploy-gate.sh — automatic deploy runner (Phase 4).
#
# Runs a target repo's production deploy script (default
# scripts/deploy-production.sh in the target repo) AUTOMATICALLY once the
# caller (usually `headlesscode orchestrate --deploy`) has decided the round
# is ready. There is no human-approval step: the approval prompt, token,
# and approval-file modes were removed, so invoking this script means
# deploying.
#
# Flow:
#   1. Validate the target repo + deploy script path (path safety: the
#      resolved script must live INSIDE the target repo root).
#   2. Print a deployment summary (what's being deployed) from a provided or
#      generated notes file / the .orchestrator-state.json batch summary.
#   3. Run the repo's deploy script, passing deploy args from DEPLOY_ARGS
#      env or CLI args after `--`.
#
# The summary is computed by src/deploy/gate-cli.ts (TypeScript, pure +
# unit-tested) — this script only does UI, path safety, and invoking
# the deploy script.
#
# Usage:
#   scripts/deploy-gate.sh <target-repo> [--batch <name>] [--notes <file>] \
#       [--deploy-script <rel>] [--deploy-args "<flags>"] [--] [deploy args...]
#
# Env:
#   DEPLOY_ARGS             deploy args forwarded to the deploy script
#   DEPLOY_SCRIPT           relative path of the deploy script inside the
#                           target repo (default scripts/deploy-production.sh)
#
# Exit codes:
#   0  deploy script executed (its own exit code is NOT masked: a failing
#      deploy script propagates its exit code)
#   2  usage / path-safety / missing deploy script error (nothing ran)

set -euo pipefail

HARNESS_ROOT="${HEADLESSCODE_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"

usage() {
    echo "Usage: $0 <target-repo> [--batch <name>] [--notes <file>] [--deploy-script <rel>] [--deploy-args \"<flags>\"] [--] [deploy args...]" >&2
    exit 2
}

if [ "$#" -lt 1 ]; then
    usage
fi

REPO=""
BATCH="round"
NOTES=""
DEPLOY_SCRIPT_REL="${DEPLOY_SCRIPT:-scripts/deploy-production.sh}"
DEPLOY_ARGS_STR="${DEPLOY_ARGS:-}"
EXTRA_ARGS=()

# ── Argument parsing ─────────────────────────────────────────────────────────
# while-loop + guarded shift (NOT a for-loop over "$@" + raw shift): the for
# form re-iterates the original list and the trailing `shift` on an exhausted
# positional list returns 1, which set -e turns into an exit 1.
PASSTHROUGH=0
while [ "$#" -gt 0 ]; do
    arg="$1"
    if [ "$PASSTHROUGH" = "1" ]; then
        EXTRA_ARGS+=("$arg")
        shift
        continue
    fi
    case "$arg" in
        --)
            PASSTHROUGH=1
            shift
            ;;
        --batch)
            BATCH="${2:-round}"
            [ "$#" -ge 2 ] && shift 2 || shift
            ;;
        --batch=*)
            BATCH="${arg#--batch=}"
            shift
            ;;
        --notes)
            NOTES="${2:-}"
            [ "$#" -ge 2 ] && shift 2 || shift
            ;;
        --notes=*)
            NOTES="${arg#--notes=}"
            shift
            ;;
        --deploy-script)
            DEPLOY_SCRIPT_REL="${2:-$DEPLOY_SCRIPT_REL}"
            [ "$#" -ge 2 ] && shift 2 || shift
            ;;
        --deploy-script=*)
            DEPLOY_SCRIPT_REL="${arg#--deploy-script=}"
            shift
            ;;
        --deploy-args)
            DEPLOY_ARGS_STR="${2:-$DEPLOY_ARGS_STR}"
            [ "$#" -ge 2 ] && shift 2 || shift
            ;;
        --deploy-args=*)
            DEPLOY_ARGS_STR="${arg#--deploy-args=}"
            shift
            ;;
        -*)
            echo "deploy-gate: unknown argument: $arg" >&2
            usage
            ;;
        *)
            if [ -z "$REPO" ]; then
                REPO="$arg"
            else
                EXTRA_ARGS+=("$arg")
            fi
            shift
            ;;
    esac
done

if [ -z "$REPO" ]; then
    echo "deploy-gate: <target-repo> is required" >&2
    usage
fi

# ── 1. Path safety ───────────────────────────────────────────────────────────
REPO="$(realpath -m "$REPO")"
if [ ! -d "$REPO" ]; then
    echo "deploy-gate: target repo does not exist: $REPO" >&2
    exit 2
fi

# Resolve the deploy script inside the repo root. Both the lexical path and
# the realpath (symlinks collapsed) must stay strictly inside the repo.
SCRIPT_ABS="$(realpath -m "$REPO/$DEPLOY_SCRIPT_REL")"
if [ "$SCRIPT_ABS" != "$REPO" ] && [ "${SCRIPT_ABS#"$REPO"/}" = "$SCRIPT_ABS" ]; then
    echo "deploy-gate: deploy script path escapes the target repo root (refusing to run): $SCRIPT_ABS" >&2
    exit 2
fi
if [ ! -f "$SCRIPT_ABS" ]; then
    echo "deploy-gate: deploy script not found: $SCRIPT_ABS" >&2
    echo "  Set DEPLOY_SCRIPT (relative to the repo root) or --deploy-script to point at the real one." >&2
    exit 2
fi

# ── 2. Deployment summary (via the TS helper) ────────────────────────────────
NOTES_ARG=""
if [ -n "$NOTES" ]; then
    NOTES_ARG="--notes '$NOTES'"
fi

GATE_OUT="$(mktemp /tmp/headlesscode-deploy-gate-XXXXXX.out)"
GATE_CLI="node --import tsx '$HARNESS_ROOT/src/deploy/gate-cli.ts'"

set +e
( eval "cd '$HARNESS_ROOT' && $GATE_CLI --repo '$REPO' --batch '$BATCH' $NOTES_ARG" ) >"$GATE_OUT" 2>&1
GATE_EXIT=$?
set -e
if [ "$GATE_EXIT" -ne 0 ]; then
    echo "deploy-gate: summary helper failed (exit $GATE_EXIT):" >&2
    cat "$GATE_OUT" >&2
    rm -f "$GATE_OUT"
    exit 2
fi

SUMMARY="$(sed -n '/^DEPLOY_SUMMARY_BEGIN$/,/^DEPLOY_SUMMARY_END$/p' "$GATE_OUT" | sed '1d;$d')"

echo ""
echo "── Deploy ────────────────────────────────────────────────"
printf '%s\n' "$SUMMARY"
echo "────────────────────────────────────────────────────────────"
echo "  deploy script: $SCRIPT_ABS"
if [ -n "$DEPLOY_ARGS_STR" ] || [ "${#EXTRA_ARGS[@]}" -gt 0 ]; then
    echo "  deploy args:   $DEPLOY_ARGS_STR ${EXTRA_ARGS[*]}"
else
    echo "  deploy args:   (none)"
fi
echo "────────────────────────────────────────────────────────────"

# ── 3. Run the deploy script (no approval step) ──────────────────────────────
# Deploy args: DEPLOY_ARGS env / --deploy-args (space-separated flags, split
# intentionally — they are operator-supplied simple flags) + anything after --.
set -- $DEPLOY_ARGS_STR "${EXTRA_ARGS[@]}"
rm -f "$GATE_OUT"
echo "deploy-gate: running: bash $SCRIPT_ABS $*"
(
    cd "$REPO" && bash "$SCRIPT_ABS" "$@"
)
