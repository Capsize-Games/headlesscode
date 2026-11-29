import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { buildProtectedPaths, parseRsiArgs } from "../config.js"
import { deploySelectedHarness } from "../controller.js"
import {
	effectiveMutationHardProtections,
	type MutationProtectionBypass,
	mutationSnapshotProtectedPathViolations,
} from "../sandbox.js"

/** Violations for changed files under a bypass (absent = locked). */
function violations(
	changed: string[],
	bypass?: MutationProtectionBypass,
): string[] {
	return mutationSnapshotProtectedPathViolations(changed, [], bypass)
}

/** Restore one env var saved before the test. */
function restoreEnv(prior: NodeJS.ProcessEnv, name: string): void {
	const value = prior[name]
	if (value === undefined) {
		delete process.env[name]
	} else {
		process.env[name] = value
	}
}

/** Throwaway git repo runner for the deploy checkout tests. */
function gitIn(repo: string): (args: string[]) => string {
	const run = (args: string[]): string =>
		execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim()
	return run
}

function testDefaultsStayLocked(): void {
	const parsed = parseRsiArgs(["--repo", "/tmp/repo"])
	assert.ok(parsed.config)
	assert.equal(parsed.config.allowHarnessEdits, undefined)
	assert.equal(parsed.config.allowTestEdits, undefined)
	assert.equal(parsed.config.autoActivateHarness, undefined)
	assert.ok(parsed.config.protectedPaths.includes("src/rsi/"))
	assert.deepEqual(
		violations(["src/rsi/controller.ts"]),
		["src/rsi/controller.ts"],
	)
	assert.deepEqual(violations(["src/engine/loop.ts"]), [])
}

function testHarnessBypassAllowsHarnessButNotSecrets(): void {
	const parsed = parseRsiArgs([
		"--repo",
		"/tmp/repo",
		"--allow-harness-edits",
	])
	assert.equal(parsed.config?.allowHarnessEdits, true)
	const bypass = { allowHarnessEdits: true }
	assert.ok(!buildProtectedPaths(bypass).includes("src/rsi/"))
	assert.deepEqual(violations(["src/rsi/controller.ts"], bypass), [])
	assert.deepEqual(violations([".env"], bypass), [".env"])
	assert.deepEqual(violations(["src/engine/loop.ts"], bypass), [])
	assert.ok(
		effectiveMutationHardProtections(bypass).includes("package.json"),
	)
}

function testTestBypassAllowsTestsButNotSecrets(): void {
	const parsed = parseRsiArgs([
		"--repo",
		"/tmp/repo",
		"--allow-test-edits",
	])
	assert.equal(parsed.config?.allowTestEdits, true)
	const bypass = { allowTestEdits: true }
	assert.deepEqual(violations(["src/engine/loop.test.ts"], bypass), [])
	assert.deepEqual(violations(["fixtures/sample.json"], bypass), [])
	assert.deepEqual(violations([".env"], bypass), [".env"])
	assert.deepEqual(
		violations(["src/rsi/controller.ts"], bypass),
		["src/rsi/controller.ts"],
	)
}

function testEnvVarsEnableBypasses(): void {
	const prior = { ...process.env }
	try {
		process.env.HEADLESSCODE_RSI_ALLOW_HARNESS_EDITS = "1"
		process.env.HEADLESSCODE_RSI_AUTO_ACTIVATE_HARNESS = "true"
		const parsed = parseRsiArgs(["--repo", "/tmp/repo"])
		assert.equal(parsed.config?.allowHarnessEdits, true)
		assert.equal(parsed.config?.autoActivateHarness, true)
	} finally {
		restoreEnv(prior, "HEADLESSCODE_RSI_ALLOW_HARNESS_EDITS")
		restoreEnv(prior, "HEADLESSCODE_RSI_AUTO_ACTIVATE_HARNESS")
	}
}

function testDeploySkipsWithoutFlagOrSelection(): void {
	const idle = { repoRoot: "/tmp/repo", dryRun: false }
	const armed = { ...idle, autoActivateHarness: true }
	const dry = { ...armed, dryRun: true }
	const none = { selected: undefined, candidates: [] as never[] }
	assert.equal(deploySelectedHarness(idle, none), undefined)
	assert.equal(deploySelectedHarness(armed, none), undefined)
	assert.equal(
		deploySelectedHarness(dry, { selected: "g0", candidates: [] }),
		undefined,
	)
}

function testDeployRejectsUnknownSelection(): void {
	assert.throws(
		() =>
			deploySelectedHarness(
				{ repoRoot: "/tmp/repo", dryRun: false, autoActivateHarness: true },
				{ selected: "missing", candidates: [] },
			),
		/unknown selected/,
	)
}

async function testDeployChecksOutSelectedOnCleanTree(): Promise<void> {
	const repo = await fs.mkdtemp(path.join(os.tmpdir(), "hc-rsi-activate-"))
	const git = gitIn(repo)
	try {
		git(["init", "-q"])
		git(["config", "user.name", "RSI test"])
		git(["config", "user.email", "rsi-test@example.invalid"])
		await fs.writeFile(path.join(repo, "harness.ts"), "export const v = 1\n")
		git(["add", "."])
		git(["commit", "-qm", "base"])
		const base = git(["rev-parse", "HEAD"])
		await fs.writeFile(path.join(repo, "harness.ts"), "export const v = 2\n")
		git(["commit", "-qam", "improved harness"])
		const improved = git(["rev-parse", "HEAD"])
		git(["checkout", "-q", base])
		const deployed = deploySelectedHarness(
			{ repoRoot: repo, dryRun: false, autoActivateHarness: true },
			{
				selected: "g0-candidate",
				candidates: [{ id: "g0-candidate", commits: [improved] } as never],
			},
		)
		assert.equal(deployed, improved)
		assert.equal(git(["rev-parse", "HEAD"]), improved)
	} finally {
		await fs.rm(repo, { recursive: true, force: true })
	}
}

async function testDeployRefusesDirtyTree(): Promise<void> {
	const repo = await fs.mkdtemp(path.join(os.tmpdir(), "hc-rsi-activate-dirty-"))
	const git = gitIn(repo)
	try {
		git(["init", "-q"])
		git(["config", "user.name", "RSI test"])
		git(["config", "user.email", "rsi-test@example.invalid"])
		await fs.writeFile(path.join(repo, "harness.ts"), "export const v = 1\n")
		git(["add", "."])
		git(["commit", "-qm", "base"])
		const base = git(["rev-parse", "HEAD"])
		await fs.writeFile(path.join(repo, "harness.ts"), "dirty\n")
		assert.throws(
			() =>
				deploySelectedHarness(
					{ repoRoot: repo, dryRun: false, autoActivateHarness: true },
					{
						selected: "g0-candidate",
						candidates: [{ id: "g0-candidate", commits: [base] } as never],
					},
				),
			/dirty working tree/,
		)
	} finally {
		await fs.rm(repo, { recursive: true, force: true })
	}
}

testDefaultsStayLocked()
testHarnessBypassAllowsHarnessButNotSecrets()
testTestBypassAllowsTestsButNotSecrets()
testEnvVarsEnableBypasses()
testDeploySkipsWithoutFlagOrSelection()
testDeployRejectsUnknownSelection()
await testDeployChecksOutSelectedOnCleanTree()
await testDeployRefusesDirtyTree()
console.log("All 8 RSI self-improvement bypass tests passed")
