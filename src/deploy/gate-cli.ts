#!/usr/bin/env tsx
/**
 * gate-cli.ts — tiny CLI wrapper around the deploy summary builder
 * (src/deploy/gate.ts). scripts/deploy-gate.sh calls this to print what
 * is being deployed before running the repo's deploy script.
 *
 * Usage:
 *   node --import tsx src/deploy/gate-cli.ts \
 *     --repo <path> [--batch <name>] [--notes <file>] [--state <file>]
 *
 * Output (parsed by the bash wrapper):
 *   DEPLOY_SUMMARY_BEGIN
 *   <multi-line deployment summary>
 *   DEPLOY_SUMMARY_END
 *
 * Exit code: 0 on success, 2 on usage errors.
 */

import * as path from "node:path"

import { buildDeploySummary } from "./gate.js"

interface CliArgs {
	repo: string
	batch?: string
	notes?: string
	state?: string
}

function parseArgs(argv: string[]): CliArgs {
	const args: CliArgs = { repo: "" }
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]
		const next = (): string | undefined => {
			const v = argv[i + 1]
			if (v === undefined || v.startsWith("--")) {
				return undefined
			}
			i++
			return v
		}
		switch (arg) {
			case "--repo":
			case "--batch":
			case "--notes":
			case "--state": {
				const v = next()
				if (v === undefined) {
					throw new Error(`Missing value for ${arg}`)
				}
				switch (arg) {
					case "--repo":
						args.repo = v
						break
					case "--batch":
						args.batch = v
						break
					case "--notes":
						args.notes = v
						break
					case "--state":
						args.state = v
						break
				}
				break
			}
			case "--help":
			case "-h":
				console.error(
					"gate-cli.ts --repo <path> [--batch <name>]",
					"[--notes <file>] [--state <file>]",
				)
				process.exit(0)
				break
			default:
				throw new Error(`Unknown argument: ${arg}`)
		}
	}
	return args
}

function main(): void {
	const args = parseArgs(process.argv.slice(2))
	if (!args.repo) {
		throw new Error("--repo <path> is required")
	}

	const batch = args.batch ?? "round"
	const statePath = args.state ?? path.join(args.repo, ".worktrees", ".orchestrator-state.json")

	const summary = buildDeploySummary({
		repo: args.repo,
		batch,
		notesPath: args.notes,
		statePath,
	})
	process.stdout.write(`DEPLOY_SUMMARY_BEGIN\n${summary}\nDEPLOY_SUMMARY_END\n`)
}

main()
