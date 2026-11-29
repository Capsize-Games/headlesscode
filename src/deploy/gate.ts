/**
 * Deploy runner support — deployment summary builder (Phase 4).
 *
 * `scripts/deploy-gate.sh` runs the target repo's deploy-production.sh
 * automatically once the orchestrator's own readiness check passes (every
 * group done, reviews clean, QA pass — see `deployGateReady` in
 * `src/orchestrator/cli.ts`). There is no human-approval step: the human
 * gate was removed, so `--deploy` means automatic deployment, not a
 * request for approval. The remaining safety properties are path safety
 * (the deploy script must resolve inside the target repo) and the summary
 * below, printed before the script runs.
 */

import * as fs from "node:fs"

// ─── Deployment summary (what is being deployed) ────────────────────────────

export interface DeploySummaryOptions {
	/** Target repo root (shown in the summary header). */
	repo: string
	/** Batch id (default: derived from the state file or "unnamed"). */
	batch?: string
	/** Optional deployment notes file; shown verbatim when present. */
	notesPath?: string
	/** Orchestrator state file (`.worktrees/.orchestrator-state.json`). */
	statePath?: string
}

/**
 * Build the human-readable deployment summary printed by the runner BEFORE
 * invoking the deploy script. Sources, in priority order:
 *   1. A provided/generated notes file (verbatim).
 *   2. The orchestrator state file's batch + per-group summary.
 *   3. A generic line (nothing to summarize).
 */
export function buildDeploySummary(options: DeploySummaryOptions): string {
	const lines: string[] = []
	lines.push(`Target repo: ${options.repo}`)

	if (options.notesPath) {
		try {
			const notes = fs.readFileSync(options.notesPath, "utf-8").trim()
			if (notes) {
				lines.push("")
				lines.push(notes)
				return lines.join("\n")
			}
		} catch {
			lines.push(`(notes file not readable: ${options.notesPath})`)
		}
	}

	if (options.statePath) {
		try {
			const raw = fs.readFileSync(options.statePath, "utf-8")
			const state = JSON.parse(raw) as {
				batch?: string
				groups?: Array<{
					name?: string
					status?: string
					issues?: number[]
					review_verdict?: string
					qa?: { verdict?: string }
				}>
			}
			const batch = options.batch ?? state.batch ?? "unnamed"
			lines.push(`Batch: ${batch}`)
			const groups = Array.isArray(state.groups) ? state.groups : []
			if (groups.length === 0) {
				lines.push("(no groups recorded in the orchestrator state file)")
			} else {
				lines.push(`Groups (${groups.length}):`)
				for (const g of groups) {
					const issues = Array.isArray(g.issues) && g.issues.length > 0 ? ` issues ${g.issues.join(",")}` : ""
					const review = g.review_verdict ? ` review=${g.review_verdict}` : ""
					const qa = g.qa?.verdict ? ` qa=${g.qa.verdict}` : ""
					lines.push(`  - ${g.name ?? "(unnamed)"}: status=${g.status ?? "?"}${issues}${review}${qa}`)
				}
			}
			return lines.join("\n")
		} catch {
			// fall through to generic
		}
	}

	lines.push(options.batch ? `Batch: ${options.batch}` : "Batch: (not provided)")
	lines.push("(no deployment notes and no orchestrator state file available — nothing to summarize)")
	return lines.join("\n")
}


