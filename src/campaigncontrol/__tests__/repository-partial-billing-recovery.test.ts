import assert from "node:assert/strict"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"
import {
	type FixtureOptions,
	assertPaidSettlement,
	cleanFixture,
	fixture,
	runRecovery,
} from "./repository-partial-billing-recovery-fixture.js"
import { reconcileClosedCurlQualificationBilling } from
	"../repository-partial-billing-recovery.js"
import {
	genuineFleetProofs,
	jobId,
	proof,
	resolvePrivateFleetRoot,
} from "./repository-partial-billing-proof-fixture.js"
import { localSignedProofs } from "./repository-partial-billing-local-proof.js"
import type { FleetRepositoryClosedSessionProof } from
	"../../rsi/fleet-repository-budget-ledger.js"

function loadProofSets(): FleetRepositoryClosedSessionProof[][] {
	const sets = [localSignedProofs(jobId)]
	const fleetRoot = resolvePrivateFleetRoot()
	if (fleetRoot) sets.push(genuineFleetProofs(jobId, fleetRoot))
	return sets
}

test("fresh real proofs settle measured usage", async (t) => {
	for (const proofReads of loadProofSets()) {
		const [first, second] = proofReads
		assert.notEqual(first!.asOfMs, second!.asOfMs)
		assert.notEqual(first!.proofSha256, second!.proofSha256)
		const f = await fixture({
			proofReads: proofReads.slice(0, 2), verifyFleetProofs: true,
		})
		await cleanFixture(t, f)
		await runRecovery(f)
		assert.equal(f.proofCalls(), 2)
		await assertPaidSettlement(f, second!.proofSha256)
	}
})

test("changed valid call and grant proofs cannot settle", async (t) => {
	for (const reads of loadProofSets()) {
		for (const changed of [reads[2]!, reads[3]!]) {
			const f = await fixture({
				proofReads: [reads[0]!, changed], verifyFleetProofs: true,
			})
			await cleanFixture(t, f)
			await assert.rejects(runRecovery(f), /proof changed before settlement/)
			assert.equal(f.proofCalls(), 2)
			assert.equal(f.settlement(), undefined)
		}
	}
})

test("missing unstaged Fleet source skips while bad env fails closed", () => {
	const savedTest = process.env.FLEET_SECURITY_WATCH_TEST_ROOT
	const savedSrc = process.env.FLEET_SOURCE_ROOT
	const missing = path.join(os.tmpdir(), "hcl-no-fleet-source-expected")
	try {
		delete process.env.FLEET_SECURITY_WATCH_TEST_ROOT
		delete process.env.FLEET_SOURCE_ROOT
		assert.equal(resolvePrivateFleetRoot(missing), null)
		process.env.FLEET_SECURITY_WATCH_TEST_ROOT = missing
		assert.throws(() => resolvePrivateFleetRoot(missing), /campaign_budget/)
		delete process.env.FLEET_SECURITY_WATCH_TEST_ROOT
		process.env.FLEET_SOURCE_ROOT = missing
		assert.throws(() => resolvePrivateFleetRoot(missing), /unavailable/)
	} finally {
		if (savedTest === undefined) delete process.env.FLEET_SECURITY_WATCH_TEST_ROOT
		else process.env.FLEET_SECURITY_WATCH_TEST_ROOT = savedTest
		if (savedSrc === undefined) delete process.env.FLEET_SOURCE_ROOT
		else process.env.FLEET_SOURCE_ROOT = savedSrc
	}
})

test("active runs and mismatched proof data stay held", async (t) => {
	const cases: FixtureOptions[] = [
		{ activeRun: true },
		{ activeJobs: true },
		{ proof: { ...proof, jobId: "other-job" } },
		{ proof: { ...proof, settledMicros: 494 } },
	]
	for (const options of cases) {
		const f = await fixture(options)
		await cleanFixture(t, f)
		await assert.rejects(runRecovery(f))
		assert.equal(f.settlement(), undefined)
	}
})

test("confirmation is checked before any proof read", async (t) => {
	const f = await fixture()
	await cleanFixture(t, f)
	await assert.rejects(
		reconcileClosedCurlQualificationBilling(jobId, "CONFIRM", f.dependencies),
		/explicit partial billing confirmation/,
	)
	assert.equal(f.proofCalls(), 0)
	assert.equal(f.settlement(), undefined)
})
