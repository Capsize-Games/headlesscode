import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import {
	isFleetTestSourceAvailable,
	requiredFleetTestRoot,
	shouldSkipFleetTest,
} from "./fleet-test-source.js"
import { runMain, type SuiteTest } from "../../test-runner.js"

const ENV_KEY = "FLEET_SECURITY_WATCH_TEST_ROOT"
const BRIDGE_REL = path.join("operations", "campaign_budget_bridge.py")

async function withEnv(
	value: string | undefined,
	fn: () => void | Promise<void>,
): Promise<void> {
	const saved = process.env[ENV_KEY]
	try {
		if (value === undefined) delete process.env[ENV_KEY]
		else process.env[ENV_KEY] = value
		await fn()
	} finally {
		if (saved === undefined) delete process.env[ENV_KEY]
		else process.env[ENV_KEY] = saved
	}
}

interface StagedRoot { root: string; cleanup: () => Promise<void> }

async function stagedRoot(): Promise<StagedRoot> {
	const root = await fs.mkdtemp(
		path.join(os.tmpdir(), "hcl-fleet-probe-"))
	await fs.mkdir(path.join(root, "operations"), { recursive: true })
	await fs.writeFile(path.join(root, BRIDGE_REL), "# staged bridge fixture\n")
	return { root, cleanup: () => fs.rm(root, { recursive: true, force: true }) }
}

function captureLog(fn: () => boolean): { skipped: boolean; lines: string[] } {
	const lines: string[] = []
	const original = console.log
	console.log = (message?: unknown): void => {
		lines.push(String(message))
	}
	try {
		return { skipped: fn(), lines }
	} finally {
		console.log = original
	}
}

async function unsetEnvSkipsWithOneLine(): Promise<void> {
	await withEnv(undefined, () => {
		assert.equal(isFleetTestSourceAvailable(), false)
		const { skipped, lines } = captureLog(() => shouldSkipFleetTest("probe"))
		assert.equal(skipped, true)
		assert.equal(lines.length, 1)
		assert.match(lines[0], /^SKIP probe: Fleet source not staged$/)
		assert.throws(() => requiredFleetTestRoot(), /staging step/)
	})
}

async function bogusPathFailsNamingBridge(): Promise<void> {
	const bogus = path.join(os.tmpdir(), "hcl-fleet-definitely-absent")
	await withEnv(bogus, () => {
		assert.equal(isFleetTestSourceAvailable(), false)
		assert.throws(
			() => requiredFleetTestRoot(),
			new RegExp(`unavailable at.*${"campaign_budget_bridge\\.py"}`),
		)
		assert.throws(() => shouldSkipFleetTest("probe"), /campaign_budget_bridge/)
	})
}

async function filePathFailsWithoutCrash(): Promise<void> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hcl-fleet-file-"))
	const file = path.join(dir, "not-a-directory")
	try {
		await fs.writeFile(file, "digest")
		await withEnv(file, () => {
			assert.equal(isFleetTestSourceAvailable(), false)
			assert.throws(() => requiredFleetTestRoot(), /campaign_budget_bridge/)
		})
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
}

async function stagedSourceRunsWithoutSkip(): Promise<void> {
	const { root, cleanup } = await stagedRoot()
	try {
		await withEnv(root, () => {
			assert.equal(isFleetTestSourceAvailable(), true)
			assert.equal(requiredFleetTestRoot(), path.resolve(root))
			const { skipped, lines } = captureLog(() => shouldSkipFleetTest("probe"))
			assert.equal(skipped, false)
			assert.deepEqual(lines, [])
		})
	} finally {
		await cleanup()
	}
}

const tests: readonly SuiteTest[] = [
	["unset env skips with one line", unsetEnvSkipsWithOneLine],
	["missing bridge fails naming the bridge", bogusPathFailsNamingBridge],
	["file path fails without a crash", filePathFailsWithoutCrash],
	["staged source never skips", stagedSourceRunsWithoutSkip],
]

runMain("fleet-test-source", tests)
