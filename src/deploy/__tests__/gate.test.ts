/**
 * Unit tests for src/deploy/gate.ts — the deployment summary builder.
 * No git, no network, no deploy script is ever touched: buildDeploySummary
 * reads only the files it is given. Run via `npm test`.
 */

import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"

import { buildDeploySummary } from "../gate.js"
import { runMain } from "../../test-runner.js"

async function tmpRepo(): Promise<string> {
	return fs.mkdtemp(path.join(os.tmpdir(), "hc-deploy-summary-"))
}

async function testNotesFileTakesPriority(): Promise<void> {
	const root = await tmpRepo()
	try {
		const notes = path.join(root, "notes.md")
		await fs.writeFile(notes, "  Release the thing.  \n", "utf-8")
		const out = buildDeploySummary({
			repo: root,
			batch: "b1",
			notesPath: notes,
			statePath: path.join(root, "missing.json"),
		})
		assert.match(out, /Release the thing\./)
		assert.match(out, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
}

async function testStateFileSummarizesGroups(): Promise<void> {
	const root = await tmpRepo()
	const group = { name: "g1", status: "done", issues: [12] }
	const withVerdicts = {
		...group, review_verdict: "clean", qa: { verdict: "pass" },
	}
	try {
		const state = path.join(root, "state.json")
		const body = JSON.stringify({ batch: "round-1", groups: [withVerdicts] })
		await fs.writeFile(state, body, "utf-8")
		const out = buildDeploySummary({ repo: root, statePath: state })
		assert.match(out, /round-1/)
		assert.match(out, /g1.*status=done/)
		assert.match(out, /review=clean.*qa=pass/)
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
}

async function testMissingEverythingFallsBackToGeneric(): Promise<void> {
	const root = await tmpRepo()
	try {
		const out = buildDeploySummary({
			repo: root,
			notesPath: path.join(root, "nope.md"),
			statePath: path.join(root, "nope.json"),
		})
		assert.match(out, /nothing to summarize/)
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
}

async function testMalformedStateJsonFallsBackWithoutThrowing(): Promise<void> {
	const root = await tmpRepo()
	try {
		const state = path.join(root, "state.json")
		await fs.writeFile(state, "{not json", "utf-8")
		const out = buildDeploySummary({ repo: root, batch: "b9", statePath: state })
		assert.match(out, /b9/)
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
}

const tests = [
	["notes file takes priority", testNotesFileTakesPriority],
	["state file summarizes groups", testStateFileSummarizesGroups],
	[
		"missing everything falls back to generic",
		testMissingEverythingFallsBackToGeneric,
	],
	[
		"malformed state JSON falls back without throwing",
		testMalformedStateJsonFallsBackWithoutThrowing,
	],
] as const

runMain("deploy summary", tests)
