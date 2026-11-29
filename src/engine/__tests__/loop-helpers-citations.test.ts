/**
 * Tests-first for the loop-helpers extraction (#184 slice).
 * Covers `countVerifiedCitations` + `matchingArtifactFileStatus`
 * (src/engine/loop.ts) with temp dirs. Imports stay on `../loop.js`
 * so they pass before the move and keep passing via the re-export.
 * Plain assert script run via `npm test` -> tsx (no framework).
 */

import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"

import {
	countVerifiedCitations,
	matchingArtifactFileStatus,
} from "../loop.js"
import { runMain } from "../../test-runner.js"

async function withWorkspace(
	fn: (ws: string) => Promise<void>,
): Promise<void> {
	const ws = await fs.mkdtemp(path.join(os.tmpdir(), "hc-cite-"))
	try {
		await fn(ws)
	} finally {
		await fs.rm(ws, { recursive: true, force: true })
	}
}

async function writeLines(ws: string, rel: string, n: number): Promise<void> {
	const abs = path.join(ws, rel)
	await fs.mkdir(path.dirname(abs), { recursive: true })
	const body = Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n")
	await fs.writeFile(abs, `${body}\n`)
}

async function testCountsRealFileLineCitations(): Promise<void> {
	await withWorkspace(async (ws) => {
		await writeLines(ws, "src/app.ts", 30)
		const n = await countVerifiedCitations(
			"see src/app.ts:10 and src/app.ts:5-7 for detail",
			ws,
		)
		assert.equal(n, 2)
	})
}

async function testIgnoresMissingFiles(): Promise<void> {
	await withWorkspace(async (ws) => {
		const n = await countVerifiedCitations("see nope/missing.ts:3 here", ws)
		assert.equal(n, 0)
	})
}

async function testIgnoresOutOfRangeLines(): Promise<void> {
	await withWorkspace(async (ws) => {
		await writeLines(ws, "src/app.ts", 3)
		const n = await countVerifiedCitations("see src/app.ts:99 there", ws)
		assert.equal(n, 0)
	})
}

async function testIgnoresBareProse(): Promise<void> {
	await withWorkspace(async (ws) => {
		assert.equal(await countVerifiedCitations("all done, great work", ws), 0)
		assert.equal(await countVerifiedCitations("see app.ts:10 here", ws), 0)
	})
}

async function testMatchingArtifactFindsGlob(): Promise<void> {
	await withWorkspace(async (ws) => {
		await writeLines(ws, "src/app.ts", 30)
		await writeLines(ws, "plans/research/notes.md", 5)
		const target = path.join(ws, "plans/research/notes.md")
		await fs.writeFile(target, "summary with proof at src/app.ts:10\n")
		const status = await matchingArtifactFileStatus(ws, "plans/research/*.md")
		assert.equal(status.found, true)
		assert.equal(status.relativePath, "plans/research/notes.md")
		assert.ok((status.citationCount ?? 0) >= 1)
		assert.ok((status.content ?? "").includes("src/app.ts:10"))
	})
}

async function testMatchingArtifactMissingDir(): Promise<void> {
	await withWorkspace(async (ws) => {
		const status = await matchingArtifactFileStatus(ws, "plans/void/*.md")
		assert.equal(status.found, false)
		assert.equal(status.citationCount, 0)
	})
}

async function testMatchingArtifactSkipsEmptyFiles(): Promise<void> {
	await withWorkspace(async (ws) => {
		const dir = path.join(ws, "plans/empty")
		await fs.mkdir(dir, { recursive: true })
		await fs.writeFile(path.join(dir, "blank.md"), "")
		const status = await matchingArtifactFileStatus(ws, "plans/empty/*.md")
		assert.equal(status.found, false)
	})
}

const tests: Array<[string, () => Promise<void>]> = [
	["citations: counts real hits", testCountsRealFileLineCitations],
	["citations: ignores missing files", testIgnoresMissingFiles],
	["citations: ignores out-of-range lines", testIgnoresOutOfRangeLines],
	["citations: ignores bare prose", testIgnoresBareProse],
	["artifact: finds glob match with citations", testMatchingArtifactFindsGlob],
	["artifact: missing dir is not found", testMatchingArtifactMissingDir],
	["artifact: empty files are skipped", testMatchingArtifactSkipsEmptyFiles],
]

runMain("", tests)
