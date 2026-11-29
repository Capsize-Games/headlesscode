import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { emitControlChangeEvent } from "../plane-events.js"
import { runMain, type SuiteTest } from "../../test-runner.js"

async function testEmitWritesRedactedBoundedEvent(): Promise<void> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "hcl-plane-"))
	try {
		emitControlChangeEvent(
			root, "budget", "limit 100 from 10.0.0.9 sk-abc123XYZ890")
		const file = path.join(root, "control-plane-events.jsonl")
		const raw = await fs.readFile(file, "utf8")
		const event = JSON.parse(raw.trim())
		assert.equal(event.agent, "headlesscode")
		assert.equal(event.kind, "gate")
		assert.equal(event.redacted, true)
		assert.ok(!raw.includes("10.0.0.9"), "ipv4 must be redacted")
		const leaked = raw.includes("sk-abc123XYZ890")
		assert.ok(!leaked, "secrets must be redacted")
	} finally { await fs.rm(root, { recursive: true, force: true }) }
}

async function testEmitNeverThrows(): Promise<void> {
	emitControlChangeEvent("/nonexistent-root-xyz", "on", "epoch 1")
	emitControlChangeEvent("", "off", "x".repeat(100_000))
}

const tests: readonly SuiteTest[] = [
	["control changes emit redacted bounded gate events",
		testEmitWritesRedactedBoundedEvent],
	["event emission never throws", testEmitNeverThrows],
]

runMain("campaign-control-plane-events", tests)
