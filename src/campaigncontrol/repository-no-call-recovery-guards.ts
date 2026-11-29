import type {
	RepositoryCampaignDefinition, RepositoryCampaignJob,
} from "./repository-campaigns.js"
import type {
	FleetRepositoryBudgetScope, FleetRepositoryNoCallProof,
} from "../rsi/fleet-repository-budget-ledger.js"
import {
	isNoModelV2RecoveryJob,
} from "./repository-no-model-recovery-scope.js"

export const RECOVERY_UUID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const GRANT_ID = /^[a-z0-9][a-z0-9._-]{0,95}$/
export const GRANT_HEX = /^[a-f0-9]{64}$/

export function validRetryParent(value: string): boolean {
	return RECOVERY_UUID.test(value)
}

export function assertRecoveryConfirmation(
	jobId: string, confirmation: string,
): void {
	if (!RECOVERY_UUID.test(jobId) ||
		confirmation !== `CONFIRM RECOVER NO-CALL ${jobId}`) {
		throw new Error("explicit no-call recovery confirmation " +
			"is required")
	}
}

export function isCurlQualificationScope(
	definition: RepositoryCampaignDefinition,
	scope: FleetRepositoryBudgetScope,
): boolean {
	return definition.id === "curl-maintenance" &&
		definition.repository === scope.repository &&
		definition.repositoryId === scope.repositoryId &&
		definition.sourceRevision === scope.sourceRevision &&
		definition.policySha256 === scope.policySha256 &&
		scope.repositoryCampaignId === definition.id &&
		scope.model === definition.model &&
		scope.profileId === "muse-spark-contributor"
}

export function assertCurlQualificationScope(
	definition: RepositoryCampaignDefinition,
	scope: FleetRepositoryBudgetScope, noModelV2: boolean,
): void {
	if (!noModelV2 && !isCurlQualificationScope(definition, scope)) {
		throw new Error("no-call recovery is outside the fixed Curl " +
			"qualification scope")
	}
}

export function isControlQuiesced(
	activeRun: unknown, enabled: boolean, noModelV2: boolean,
): boolean {
	return activeRun === null &&
		(!noModelV2 || enabled === false)
}

export function assertControlQuiesced(
	activeRun: unknown, enabled: boolean, noModelV2: boolean,
	preconditions: string,
): void {
	if (!isControlQuiesced(activeRun, enabled, noModelV2)) {
		throw new Error(preconditions)
	}
}

function hasRecoverablePurpose(
	job: RepositoryCampaignJob,
	definition: RepositoryCampaignDefinition,
): boolean {
	return job.purpose === "qualification" ||
		(definition.id === "curl-historical-repair-v2" &&
			isNoModelV2RecoveryJob(job))
}

function hasRecoverableIdentity(
	job: RepositoryCampaignJob,
	definition: RepositoryCampaignDefinition,
): boolean {
	return job.id !== undefined &&
		job.campaignId === definition.id &&
		job.advisoryId === "CVE-2026-92390" &&
		hasRecoverablePurpose(job, definition) &&
		job.status === "ambiguous" &&
		typeof job.claimId === "string" &&
		RECOVERY_UUID.test(job.claimId) &&
		Number.isSafeInteger(job.epoch) && job.epoch > 0
}

function hasExpiredUnsettledLease(
	job: RepositoryCampaignJob, now: number,
): boolean {
	return job.progress !== undefined &&
		Number.isSafeInteger(job.progress.leaseExpiresAt) &&
		job.progress.leaseExpiresAt <= now &&
		job.settledMicros > 0 && job.settledTokens > 0 &&
		job.reservedMicros === 0 && job.reservedTokens === 0
}

export function isRecoverableTarget(
	job: RepositoryCampaignJob | undefined,
	definition: RepositoryCampaignDefinition, now: number,
): job is RepositoryCampaignJob {
	return !!job && hasRecoverableIdentity(job, definition) &&
		hasExpiredUnsettledLease(job, now)
}

export function recoverableTarget(
	job: RepositoryCampaignJob | undefined,
	activeJobs: unknown[],
	definition: RepositoryCampaignDefinition, now: number,
	preconditions: string,
): RepositoryCampaignJob {
	if (activeJobs.length ||
		!isRecoverableTarget(job, definition, now)) {
		throw new Error(preconditions)
	}
	return job
}

export function proofMatchesRepository(
	proof: FleetRepositoryNoCallProof,
	scope: FleetRepositoryBudgetScope,
): boolean {
	return proof.repositoryCampaignId === scope.repositoryCampaignId &&
		proof.repositoryId === scope.repositoryId &&
		proof.repository === scope.repository &&
		proof.sourceRevision === scope.sourceRevision &&
		proof.policySha256 === scope.policySha256 &&
		proof.repositoryEpoch === scope.repositoryEpoch
}

function proofMatchesScopeIdentity(
	proof: FleetRepositoryNoCallProof, jobId: string,
	scope: FleetRepositoryBudgetScope, keyIdentity: string,
): boolean {
	return proof.jobId === jobId &&
		proof.campaignId === "fleet-security-watch" &&
		proofMatchesRepository(proof, scope) &&
		proof.model === scope.model &&
		proof.profileId === scope.profileId &&
		proof.keyIdentity === keyIdentity
}

function proofCountsAreFresh(
	proof: FleetRepositoryNoCallProof,
): boolean {
	return !!proof.counts &&
		Number.isSafeInteger(proof.asOfMs) &&
		Date.now() - proof.asOfMs <= 60_000 &&
		proof.asOfMs <= Date.now() + 60_000 &&
		[proof.counts.grants, proof.counts.calls,
			proof.counts.denials].every((n) =>
			Number.isSafeInteger(n) && n >= 0)
}

export function assertProofMatches(
	proof: FleetRepositoryNoCallProof, jobId: string,
	scope: FleetRepositoryBudgetScope, keyIdentity: string,
): void {
	if (!proofMatchesScopeIdentity(proof, jobId, scope,
		keyIdentity) || !proofCountsAreFresh(proof) ||
		!isAcceptedNoCallProof(proof)) {
		throw new Error("Fleet no-call proof does not match this " +
			"exact job and repository scope")
	}
}

function hasZeroCallActivity(
	proof: FleetRepositoryNoCallProof,
): boolean {
	return !!proof.counts && proof.counts.calls === 0 &&
		proof.counts.denials === 0
}

function isUnusedGrantProof(
	proof: FleetRepositoryNoCallProof,
): boolean {
	return proof.grant === null &&
		proof.disposition === "no-recorded-provider-activity"
}

function grantBoundsAreSane(
	grant: { issuedAtMs: number; deadlineAtMs: number },
	asOfMs: number,
): boolean {
	return Number.isSafeInteger(grant.issuedAtMs) &&
		grant.issuedAtMs >= 0 && grant.issuedAtMs <= asOfMs &&
		Number.isSafeInteger(grant.deadlineAtMs) &&
		grant.deadlineAtMs > grant.issuedAtMs &&
		grant.deadlineAtMs <= asOfMs
}

function isExpiredGrantProof(
	proof: FleetRepositoryNoCallProof,
): boolean {
	const grant = proof.grant
	return proof.counts.grants === 1 &&
		proof.disposition === "expired-unused-grant" &&
		!!grant && grantBoundsAreSane(grant, proof.asOfMs) &&
		Number.isSafeInteger(grant.controlEpoch) &&
		grant.controlEpoch >= 0 && GRANT_ID.test(grant.runId) &&
		GRANT_HEX.test(grant.grantSha256)
}

export function isAcceptedNoCallProof(
	proof: FleetRepositoryNoCallProof,
): boolean {
	if (!hasZeroCallActivity(proof)) return false
	if (proof.counts.grants === 0) return isUnusedGrantProof(proof)
	if (proof.model === "none" || proof.profileId === "no-model") {
		return false
	}
	return isExpiredGrantProof(proof)
}

export function assertProofIsProved(
	proof: FleetRepositoryNoCallProof, held: string,
): void {
	if (!proof.proved) throw new Error(held)
}
