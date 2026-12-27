import { createHash } from "node:crypto"
import type {
	FleetRepositoryClosedSessionProof,
} from "../../rsi/fleet-repository-budget-ledger.js"
import { scope } from "./repository-partial-billing-proof-fixture.js"

const KEY_ID = "a".repeat(64)

function canonical(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value)
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
	const entries = Object.entries(value as Record<string, unknown>)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
	const body = entries
		.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
		.join(",")
	return `{${body}}`
}

function sha256(value: unknown): string {
	return createHash("sha256").update(canonical(value)).digest("hex")
}

function signProof(
	draft: Omit<FleetRepositoryClosedSessionProof, "proofSha256">,
): FleetRepositoryClosedSessionProof {
	return { ...draft, proofSha256: sha256(draft) }
}

function makeLimits(): Record<string, unknown> {
	return {
		maxCalls: 2, maxInputTokensPerCall: 32_000, maxOutputTokensPerCall: 4_000,
		maxTotalTokens: 72_000, maxDurationMs: 300_000, maxRequestBytes: 32_768,
		maxResponseBytes: 65_536, maxInputPricePerMillionUsd: "0.1",
		maxOutputPricePerMillionUsd: "0.2", maxCallSpendUsd: 4_000,
		maxJobSpendUsd: 8_000, maxCampaignSpendUsd: 20_000,
	}
}

function makeSettlement(
	tokens: number,
	costUsd: number,
	completedAt: string,
): Record<string, unknown> {
	return {
		state: "complete", qualified: true, returnedModel: scope.model,
		returnedProvider: "meta", providerRequestId: `req-${tokens}`,
		promptTokens: tokens - 1_000, completionTokens: 1_000, costUsd,
		responseSha256: "e".repeat(64), completedAt,
	}
}

function makeCalls(
	now: number,
): FleetRepositoryClosedSessionProof["calls"] {
	const firstAt = new Date(now - 200_000).toISOString()
	const secondAt = new Date(now - 100_000).toISOString()
	return [
		{
			callId: "qualification-call-1", attemptId: "attempt-1",
			requestSha256: "c".repeat(64), reservedMicros: 4_000,
			reservedTokens: 36_000, actualMicros: 220, actualTokens: 3_000,
			settlement: makeSettlement(3_000, 0.00022, firstAt),
		},
		{
			callId: "qualification-call-2", attemptId: "attempt-2",
			requestSha256: "d".repeat(64), reservedMicros: 4_000,
			reservedTokens: 36_000, actualMicros: 273, actualTokens: 3_064,
			settlement: makeSettlement(3_064, 0.000273, secondAt),
		},
	]
}

function makeGrant(
	job: string,
	runId: string,
	now: number,
): FleetRepositoryClosedSessionProof["grant"] {
	const limits = makeLimits()
	const issuedAtMs = now - 400_000
	const deadlineAtMs = now - 100_000
	const grantSha256 = sha256({
		...scope, campaignId: "fleet-security-watch", keyIdentity: KEY_ID,
		jobId: job, runId, controlEpoch: 23, issuedAtMs, deadlineAtMs, limits,
	})
	return { grantSha256, runId, controlEpoch: 23, issuedAtMs, deadlineAtMs,
		limits }
}

function baseDraft(
	job: string,
	asOfMs: number,
	now: number,
): Omit<FleetRepositoryClosedSessionProof, "proofSha256"> {
	return {
		schemaVersion: 1, campaignId: "fleet-security-watch", ...scope,
		keyIdentity: KEY_ID, jobId: job, asOfMs,
		grant: makeGrant(job, "run-123", now), calls: makeCalls(now),
		denials: [{ statusCode: 429, reason: "budget-or-fence", count: 1 }],
		settledMicros: 493, settledTokens: 6_064,
	}
}

export function localSignedProofs(
	job: string,
): FleetRepositoryClosedSessionProof[] {
	const now = Date.now()
	const first = signProof(baseDraft(job, now - 2_000, now))
	const second = signProof(baseDraft(job, now, now))
	const callDraft = structuredClone(baseDraft(job, now, now))
	callDraft.calls[0]!.requestSha256 = "f".repeat(64)
	const grantDraft = structuredClone(baseDraft(job, now, now))
	grantDraft.grant = makeGrant(job, "run-proof-changed", now)
	return [first, second, signProof(callDraft), signProof(grantDraft)]
}
