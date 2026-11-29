/**
 * Unit tests for the Phase 4 deploy readiness check
 * (deployGateReady in src/orchestrator/cli.ts).
 *
 * With the human-approval step removed, this fail-closed readiness check is
 * the only thing standing between a bad round and an automatic production
 * deploy — every branch below is pinned. No git, no network, no processes:
 * pure function over caller-supplied state. Run via `npm test`.
 */

import assert from "node:assert/strict"

import { deployGateReady } from "../cli.js"
import type { OrchestratorGroup, OrchestratorState } from "../state.js"
import { runMain } from "../../test-runner.js"

type GateOptions = Parameters<typeof deployGateReady>[1]

function options(over: { review?: boolean; qa?: boolean } = {}): GateOptions {
	return { review: true, qa: true, ...over } as GateOptions
}

function group(over: Partial<OrchestratorGroup> = {}): OrchestratorGroup {
	return {
		name: "w1",
		status: "done",
		...over,
	} as OrchestratorGroup
}

function passedGroup(): OrchestratorGroup {
	return group({
		review_verdict: "clean",
		qa: { status: "done", verdict: "pass", evidence: "e", updated: "t" },
	})
}

function stateOf(groups: OrchestratorGroup[]): OrchestratorState {
	return { groups } as OrchestratorState
}

async function testReadyWhenDoneCleanPass(): Promise<void> {
	const gate = deployGateReady(stateOf([passedGroup()]), options())
	assert.equal(gate.ready, true)
}

async function testReadyWithoutReviewWhenDisabled(): Promise<void> {
	const gate = deployGateReady(
		stateOf([group({ qa: { status: "done", verdict: "pass", evidence: "e", updated: "t" } })]),
		options({ review: false }),
	)
	assert.equal(gate.ready, true)
}

async function testReadyWithoutQaWhenDisabled(): Promise<void> {
	const gate = deployGateReady(
		stateOf([group({ review_verdict: "clean" })]),
		options({ qa: false }),
	)
	assert.equal(gate.ready, true)
}

async function testEmptyStateRefuses(): Promise<void> {
	const gate = deployGateReady(stateOf([]), options())
	assert.equal(gate.ready, false)
	assert.match(gate.reason ?? "", /no groups/)
}

async function testFailedGroupRefuses(): Promise<void> {
	const gate = deployGateReady(
		stateOf([passedGroup(), group({ status: "failed" })]),
		options(),
	)
	assert.equal(gate.ready, false)
	assert.match(gate.reason ?? "", /failed/)
}

async function testNeedsHumanRefuses(): Promise<void> {
	const gate = deployGateReady(
		stateOf([passedGroup(), group({ status: "needs-human" })]),
		options(),
	)
	assert.equal(gate.ready, false)
	assert.match(gate.reason ?? "", /human attention/)
}

async function testRunningGroupRefuses(): Promise<void> {
	const gate = deployGateReady(
		stateOf([passedGroup(), group({ status: "running" })]),
		options(),
	)
	assert.equal(gate.ready, false)
	assert.match(gate.reason ?? "", /done/)
}

async function testFindingVerdictRefuses(): Promise<void> {
	const gate = deployGateReady(
		stateOf([passedGroup(), group({ review_verdict: "finding" })]),
		options(),
	)
	assert.equal(gate.ready, false)
	assert.match(gate.reason ?? "", /reviewed clean/)
}

async function testMissingQaRecordRefuses(): Promise<void> {
	const gate = deployGateReady(
		stateOf([passedGroup(), group({ review_verdict: "clean" })]),
		options(),
	)
	assert.equal(gate.ready, false)
	assert.match(gate.reason ?? "", /QA/)
}

async function testFailedQaRefuses(): Promise<void> {
	const gate = deployGateReady(
		stateOf([
			passedGroup(),
			group({
				review_verdict: "clean",
				qa: { status: "done", verdict: "fail", evidence: "e", updated: "t" },
			}),
		]),
		options(),
	)
	assert.equal(gate.ready, false)
	assert.match(gate.reason ?? "", /QA/)
}

async function testFailedPlusNeedsHumanStillRefusesAsFailed(): Promise<void> {
	const gate = deployGateReady(
		stateOf([group({ status: "failed" }), group({ status: "needs-human" })]),
		options(),
	)
	assert.equal(gate.ready, false)
	assert.match(gate.reason ?? "", /failed/)
}

const tests = [
	["ready when done + clean + pass", testReadyWhenDoneCleanPass],
	["ready without review when disabled", testReadyWithoutReviewWhenDisabled],
	["ready without QA when disabled", testReadyWithoutQaWhenDisabled],
	["empty state refuses", testEmptyStateRefuses],
	["failed group refuses", testFailedGroupRefuses],
	["needs-human group refuses", testNeedsHumanRefuses],
	["running group refuses", testRunningGroupRefuses],
	["finding verdict refuses", testFindingVerdictRefuses],
	["missing QA record refuses", testMissingQaRecordRefuses],
	["failed QA refuses", testFailedQaRefuses],
	["failed + needs-human still refuses as failed", testFailedPlusNeedsHumanStillRefusesAsFailed],
] as const

runMain("deploy readiness", tests)
