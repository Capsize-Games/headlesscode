import * as path from "node:path"
import type { RepositoryCampaignJob } from "./repository-campaigns.js"
import type {
	FleetRepositoryBudgetScope, FleetRepositoryNoCallProof,
} from "../rsi/fleet-repository-budget-ledger.js"
import {
	GRANT_HEX, isAcceptedNoCallProof, proofMatchesRepository,
	validRetryParent,
} from "./repository-no-call-recovery-guards.js"

function hasQualificationOrigins(
	job: RepositoryCampaignJob, noModelV2: boolean,
): boolean {
	return (noModelV2 || (job.campaignId === "curl-maintenance" &&
		job.purpose === "qualification")) &&
		job.advisoryId === "CVE-2026-92390" &&
		job.status === "failed"
}

function hasZeroCostSettlement(job: RepositoryCampaignJob): boolean {
	return (job.retryOf === undefined ||
		validRetryParent(job.retryOf)) &&
		job.settledMicros === 0 && job.settledTokens === 0 &&
		job.reservedMicros === 0 && job.reservedTokens === 0
}

function hasClaimableReadiness(job: RepositoryCampaignJob): boolean {
	return !!job.progress && !!job.claimId &&
		Number.isSafeInteger(job.epoch)
}

export function isQualifiedRetryTarget(
	job: RepositoryCampaignJob, noModelV2: boolean,
): boolean {
	return hasQualificationOrigins(job, noModelV2) &&
		hasZeroCostSettlement(job) &&
		hasClaimableReadiness(job)
}

export function assertQualifiedRetryTarget(
	job: RepositoryCampaignJob, noModelV2: boolean,
): void {
	if (!isQualifiedRetryTarget(job, noModelV2)) {
		throw new Error("retry target is not a recovered zero-cost " +
			"Curl qualification")
	}
}

export function uniqueProofDigest(job: RepositoryCampaignJob): string {
	const progress = job.progress
	if (!progress) {
		throw new Error("retry target has no unique no-call proof " +
			"reference")
	}
	const refs = progress.evidenceRefs.filter((ref) =>
		ref.kind === "no-call-proof")
	if (refs.length !== 1 || !GRANT_HEX.test(refs[0]!.id)) {
		throw new Error("retry target has no unique no-call proof " +
			"reference")
	}
	return refs[0]!.id
}

export function proofDirectory(storePath: string): string {
	return path.join(path.dirname(path.resolve(storePath)),
		"no-call-proofs")
}

export function proofFilename(
	job: RepositoryCampaignJob, digest: string,
): string {
	return `${job.id}-${job.claimId}-${job.epoch}-${digest}.json`
}

function recordHasRecoveryShape(
	record: Record<string, unknown>,
	job: RepositoryCampaignJob,
): boolean {
	return Object.keys(record).sort().join(",") ===
		"claimId,epoch,jobId,proof,schemaVersion" &&
		record.schemaVersion === 1 &&
		record.claimId === job.claimId &&
		record.epoch === job.epoch && record.jobId === job.id &&
		!!record.proof
}

function proofMatchesRecoveryScope(
	proof: FleetRepositoryNoCallProof,
	job: RepositoryCampaignJob,
	scope: FleetRepositoryBudgetScope, keyIdentity: string,
): boolean {
	return proof.jobId === job.id &&
		proof.campaignId === "fleet-security-watch" &&
		proofMatchesRepository(proof, scope) &&
		proof.model === scope.model &&
		proof.profileId === scope.profileId &&
		proof.keyIdentity === keyIdentity
}

function proofMatchesRecoveryFreshness(
	proof: FleetRepositoryNoCallProof,
): boolean {
	return Number.isSafeInteger(proof.repositoryEpoch) &&
		Number.isSafeInteger(proof.asOfMs) &&
		proof.asOfMs <= Date.now() + 60_000 &&
		!!proof.counts && proof.counts.calls === 0 &&
		proof.counts.denials === 0
}

export function assertRecoveryRecord(
	record: Record<string, unknown>,
	job: RepositoryCampaignJob,
	scope: FleetRepositoryBudgetScope, keyIdentity: string,
): void {
	const proof = record.proof as
		FleetRepositoryNoCallProof | undefined
	if (!recordHasRecoveryShape(record, job) || !proof ||
		proof.proved !== true || !isAcceptedNoCallProof(proof) ||
		!proofMatchesRecoveryScope(proof, job, scope,
			keyIdentity) ||
		!proofMatchesRecoveryFreshness(proof)) {
		throw new Error("no-call proof artifact does not match the " +
			"recovered Curl attempt")
	}
}
