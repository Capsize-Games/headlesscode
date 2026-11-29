/**
 * Tests-first for the loop-helpers extraction (#184 slice).
 * Covers the `env*` overrides (src/engine/loop.ts). Imports stay on
 * `../loop.js` so they pass before the move and keep passing via
 * the re-export. Plain assert script run via `npm test` -> tsx.
 */

import assert from "node:assert/strict"

import {
	DEFAULT_ARTIFACT_REJECTION_NUDGE_THRESHOLD,
	DEFAULT_IDENTICAL_CALL_REPEAT_PENALTY_BOOST,
	DEFAULT_READ_ONLY_NUDGE_THRESHOLD,
	DEFAULT_READ_ONLY_STALL_LIMIT,
	DEFAULT_TOOL_FAILURE_NUDGE_THRESHOLD,
	envArtifactRejectionNudgeThreshold,
	envIdenticalCallRepeatPenaltyBoost,
	envMaxPauseMs,
	envReadOnlyNudgeThreshold,
	envReadOnlyStallLimit,
	envStreaming,
	envToolFailureNudgeThreshold,
} from "../loop.js"
import { runMain } from "../../test-runner.js"

function withEnv(key: string, value: string | undefined, fn: () => void): void {
	const prev = process.env[key]
	try {
		if (value === undefined) delete process.env[key]
		else process.env[key] = value
		fn()
	} finally {
		if (prev === undefined) delete process.env[key]
		else process.env[key] = prev
	}
}

function testMaxPauseMs(): void {
	withEnv("HEADLESSCODE_MAX_PAUSE_MS", undefined, () => {
		assert.equal(envMaxPauseMs(), undefined)
	})
	withEnv("HEADLESSCODE_MAX_PAUSE_MS", "60000", () => {
		assert.equal(envMaxPauseMs(), 60000)
	})
	withEnv("HEADLESSCODE_MAX_PAUSE_MS", "junk", () => {
		assert.equal(envMaxPauseMs(), undefined)
	})
	withEnv("HEADLESSCODE_MAX_PAUSE_MS", "-5", () => {
		assert.equal(envMaxPauseMs(), undefined)
	})
}

function testReadOnlyNudgeThreshold(): void {
	withEnv("HEADLESSCODE_READ_ONLY_NUDGE_THRESHOLD", undefined, () => {
		assert.equal(envReadOnlyNudgeThreshold(), DEFAULT_READ_ONLY_NUDGE_THRESHOLD)
	})
	withEnv("HEADLESSCODE_READ_ONLY_NUDGE_THRESHOLD", "12", () => {
		assert.equal(envReadOnlyNudgeThreshold(), 12)
	})
	withEnv("HEADLESSCODE_READ_ONLY_NUDGE_THRESHOLD", "0", () => {
		assert.equal(envReadOnlyNudgeThreshold(), DEFAULT_READ_ONLY_NUDGE_THRESHOLD)
	})
	withEnv("HEADLESSCODE_READ_ONLY_NUDGE_THRESHOLD", "bogus", () => {
		assert.equal(envReadOnlyNudgeThreshold(), DEFAULT_READ_ONLY_NUDGE_THRESHOLD)
	})
}

function testReadOnlyStallLimit(): void {
	withEnv("HEADLESSCODE_READ_ONLY_STALL_LIMIT", undefined, () => {
		assert.equal(envReadOnlyStallLimit(), DEFAULT_READ_ONLY_STALL_LIMIT)
	})
	withEnv("HEADLESSCODE_READ_ONLY_STALL_LIMIT", "50", () => {
		assert.equal(envReadOnlyStallLimit(), 50)
	})
	withEnv("HEADLESSCODE_READ_ONLY_STALL_LIMIT", "nope", () => {
		assert.equal(envReadOnlyStallLimit(), DEFAULT_READ_ONLY_STALL_LIMIT)
	})
}

function testToolFailureNudgeThreshold(): void {
	withEnv("HEADLESSCODE_TOOL_FAILURE_NUDGE_THRESHOLD", undefined, () => {
		const actual = envToolFailureNudgeThreshold()
		assert.equal(actual, DEFAULT_TOOL_FAILURE_NUDGE_THRESHOLD)
	})
	withEnv("HEADLESSCODE_TOOL_FAILURE_NUDGE_THRESHOLD", "4", () => {
		assert.equal(envToolFailureNudgeThreshold(), 4)
	})
}

function testArtifactRejectionNudgeThreshold(): void {
	withEnv("HEADLESSCODE_ARTIFACT_REJECTION_NUDGE_THRESHOLD", undefined, () => {
		assert.equal(
			envArtifactRejectionNudgeThreshold(),
			DEFAULT_ARTIFACT_REJECTION_NUDGE_THRESHOLD,
		)
	})
	withEnv("HEADLESSCODE_ARTIFACT_REJECTION_NUDGE_THRESHOLD", "5", () => {
		assert.equal(envArtifactRejectionNudgeThreshold(), 5)
	})
}

function testIdenticalCallRepeatPenaltyBoost(): void {
	withEnv("HEADLESSCODE_IDENTICAL_CALL_REPEAT_PENALTY_BOOST", undefined, () => {
		assert.equal(
			envIdenticalCallRepeatPenaltyBoost(),
			DEFAULT_IDENTICAL_CALL_REPEAT_PENALTY_BOOST,
		)
	})
	withEnv("HEADLESSCODE_IDENTICAL_CALL_REPEAT_PENALTY_BOOST", "2", () => {
		assert.equal(envIdenticalCallRepeatPenaltyBoost(), 2)
	})
	withEnv("HEADLESSCODE_IDENTICAL_CALL_REPEAT_PENALTY_BOOST", "1", () => {
		assert.equal(
			envIdenticalCallRepeatPenaltyBoost(),
			DEFAULT_IDENTICAL_CALL_REPEAT_PENALTY_BOOST,
		)
	})
}

function testStreamingOptIn(): void {
	withEnv("HEADLESSCODE_STREAM", undefined, () => {
		assert.equal(envStreaming(), false)
	})
	for (const raw of ["1", "true", "TRUE", "yes", "on"]) {
		withEnv("HEADLESSCODE_STREAM", raw, () => {
			assert.equal(envStreaming(), true, `expected ${raw} to opt in`)
		})
	}
	withEnv("HEADLESSCODE_STREAM", "0", () => {
		assert.equal(envStreaming(), false)
	})
	withEnv("HEADLESSCODE_STREAM", "", () => {
		assert.equal(envStreaming(), false)
	})
}

const tests: Array<[string, () => void]> = [
	["env: max pause ms", testMaxPauseMs],
	["env: read-only nudge threshold", testReadOnlyNudgeThreshold],
	["env: read-only stall limit", testReadOnlyStallLimit],
	["env: tool failure nudge threshold", testToolFailureNudgeThreshold],
	["env: artifact rejection threshold", testArtifactRejectionNudgeThreshold],
	["env: identical-call penalty boost", testIdenticalCallRepeatPenaltyBoost],
	["env: streaming opt-in", testStreamingOptIn],
]

runMain("", tests)
