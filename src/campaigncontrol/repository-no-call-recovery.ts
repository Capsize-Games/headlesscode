import { spawnSync } from "node:child_process"
import * as fsSync from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import type { CampaignControlStore } from "./store.js"
import {
	RepositoryCampaignStore, type ClaimedRepositoryJob,
	type RepositoryCampaignDefinition,
	type RepositoryCampaignJob,
} from "./repository-campaigns.js"
import { CURL_PRIVATE_SOURCE_ROOT } from "./repository-curl-runtime.js"
import { CAMPAIGN_CONTROL_FILE } from "./paths.js"
import { withCampaignDispatchFence } from "./repository-run-lease.js"
import type {
	FleetRepositoryBudgetLedger, FleetRepositoryBudgetScope,
	FleetRepositoryNoCallProof,
} from "../rsi/fleet-repository-budget-ledger.js"
import {
	isNoModelV2RecoveryScope, isNoModelV2RecoveryJob,
	listCurlV2RecoveryContainers,
} from "./repository-no-model-recovery-scope.js"
import {
	assertControlQuiesced, assertCurlQualificationScope,
	assertProofIsProved, assertProofMatches,
	assertRecoveryConfirmation, recoverableTarget,
} from "./repository-no-call-recovery-guards.js"
import {
	assertQualifiedRetryTarget, assertRecoveryRecord,
	proofDirectory, proofFilename, uniqueProofDigest,
} from "./repository-no-call-recovery-verify.js"
import {
	assertOwnerOnlyStat, parseProofRecord, persistProof,
	readProofBytes,
} from "./repository-no-call-recovery-artifacts.js"
import * as fs from "node:fs/promises"

const DOCKER_SOCKET = "unix:///var/run/docker.sock"

export interface RepositoryNoCallRecoveryDependencies {
	store: RepositoryCampaignStore
	controlStore: CampaignControlStore
	ledger: FleetRepositoryBudgetLedger
	definition: RepositoryCampaignDefinition
	scope: FleetRepositoryBudgetScope
	expectedKeyIdentity: string
	storePath: string
	listRunningSandboxes?: () => string[]
	listRunningRepairContainers?: (job: RepositoryCampaignJob) => string[]
	worktreeRoot?: string
	clock?: () => number
	withDispatchFence?: <T>(operation: () => Promise<T>) => Promise<T>
}

export interface RecoveredSettlement {
	jobId: string
	status: "failed"
	settledMicros: 0
	settledTokens: 0
	proofSha256: string
}

/** Explicit owner-only recovery; settles a proven failure, queues no retry. */
export async function recoverAmbiguousPrepareWithNoCallProof(
	jobId: string, confirmation: string,
	dependencies: RepositoryNoCallRecoveryDependencies,
): Promise<RecoveredSettlement> {
	assertRecoveryConfirmation(jobId, confirmation)
	const { definition, scope } = dependencies
	const noModelV2 = isNoModelV2RecoveryScope(definition, scope)
	assertCurlQualificationScope(definition, scope, noModelV2)
	const now = dependencies.clock?.() ?? Date.now()
	const prepared = await prepareRecovery(dependencies, jobId,
		noModelV2, now)
	const withFence = dependencies.withDispatchFence ??
		((operation) => withCampaignDispatchFence(
			CAMPAIGN_CONTROL_FILE, operation))
	return await withFence(() => settleRecoveredNoCall(
		dependencies, prepared.target, prepared.proof, noModelV2))
}

async function prepareRecovery(
	dependencies: RepositoryNoCallRecoveryDependencies,
	jobId: string, noModelV2: boolean, now: number,
): Promise<{ target: RepositoryCampaignJob;
	proof: FleetRepositoryNoCallProof }> {
	const { definition, scope } = dependencies
	const initial = await dependencies.controlStore.snapshot(
		new Date(now))
	assertControlQuiesced(initial.activeRun, initial.enabled,
		noModelV2, "no-call recovery requires no active global " +
		"run and budget-only recovery requires Off")
	const view = await dependencies.store.recoveryView(jobId,
		new Date(now))
	const target = recoverableTarget(view.job, view.activeJobs,
		definition, now, "no-call recovery requires one expired " +
		"ambiguous prepare attempt and no active worker")
	await assertExecutionEnvironment(dependencies, target, noModelV2)
	const proof = await proveRecoveryTarget(dependencies, jobId, target, scope)
	return { target, proof }
}

async function proveRecoveryTarget(
	dependencies: RepositoryNoCallRecoveryDependencies,
	jobId: string, target: RepositoryCampaignJob,
	scope: FleetRepositoryBudgetScope,
): Promise<FleetRepositoryNoCallProof> {
	const proof = await dependencies.ledger.proveNoCall(jobId,
		scope.repositoryEpoch)
	assertProofMatches(proof, target.id, scope,
		dependencies.expectedKeyIdentity)
	assertProofIsProved(proof, "Fleet records provider activity " +
		"for this job; ambiguous usage remains held")
	return proof
}

async function settleRecoveredNoCall(
	dependencies: RepositoryNoCallRecoveryDependencies,
	target: RepositoryCampaignJob,
	proof: FleetRepositoryNoCallProof, noModelV2: boolean,
): Promise<RecoveredSettlement> {
	await revalidateSettlement(dependencies, target, noModelV2)
	await assertExecutionEnvironment(dependencies, target, noModelV2)
	const { scope } = dependencies
	assertProofMatches(proof, target.id, scope,
		dependencies.expectedKeyIdentity)
	assertProofIsProved(proof, "Fleet records provider activity " +
		"for this job; ambiguous usage remains held")
	return await completeSettlement(dependencies, target, proof)
}

async function revalidateSettlement(
	dependencies: RepositoryNoCallRecoveryDependencies,
	target: RepositoryCampaignJob, noModelV2: boolean,
): Promise<void> {
	const { definition } = dependencies
	const latestControl = await dependencies.controlStore.snapshot(
		new Date())
	const latestJobs = await dependencies.store.recoveryView(
		target.id)
	assertControlQuiesced(latestControl.activeRun,
		latestControl.enabled, noModelV2, "no-call recovery " +
		"preconditions changed before settlement")
	recoverableTarget(latestJobs.job, latestJobs.activeJobs,
		definition, Date.now(), "no-call recovery preconditions " +
		"changed before settlement")
}

async function completeSettlement(
	dependencies: RepositoryNoCallRecoveryDependencies,
	target: RepositoryCampaignJob,
	proof: FleetRepositoryNoCallProof,
): Promise<RecoveredSettlement> {
	const claim = { claimId: target.claimId!, epoch: target.epoch,
		job: target } as ClaimedRepositoryJob
	const proofSha256 = await persistProof(dependencies.storePath,
		claim, proof)
	await dependencies.store.settleRecoveredClaim(claim,
		{ status: "failed", actualMicros: 0, actualTokens: 0,
			proofSha256 }, new Date())
	return { jobId: target.id, status: "failed", settledMicros: 0,
		settledTokens: 0, proofSha256 }
}

async function assertExecutionEnvironment(
	dependencies: RepositoryNoCallRecoveryDependencies,
	target: RepositoryCampaignJob, noModelV2: boolean,
): Promise<void> {
	assertNoActiveCurlWorktrees(dependencies.worktreeRoot ??
		path.join(CURL_PRIVATE_SOURCE_ROOT, ".worktrees"))
	const listSandboxes = dependencies.listRunningSandboxes ??
		listRunningOpenShellSandboxes
	if (listSandboxes().length) {
		throw new Error("no-call recovery requires no running " +
			"OpenShell sandbox")
	}
	const listRepair = dependencies.listRunningRepairContainers ??
		listCurlV2RecoveryContainers
	if (noModelV2 && listRepair(target).length) {
		throw new Error("no-call recovery requires Curl v2 " +
			"containers absent")
	}
}

/** Verify the immutable no-call artifact before a retry child. */
export async function verifyRecoveredNoCallArtifact(
	job: RepositoryCampaignJob, storePath: string,
	scope: FleetRepositoryBudgetScope, keyIdentity: string,
): Promise<string> {
	const noModelV2 = isNoModelV2RecoveryJob(job) &&
		scope.profileId === "no-model" && scope.model === "none"
	assertQualifiedRetryTarget(job, noModelV2)
	const digest = uniqueProofDigest(job)
	const directory = proofDirectory(storePath)
	await assertOwnerOnlyStat(await fs.lstat(directory),
		"no-call proof directory is not owner-only")
	const target = path.join(directory, proofFilename(job, digest))
	const bytes = await readProofBytes(target, digest)
	const record = parseProofRecord(bytes)
	assertRecoveryRecord(record, job, scope, keyIdentity)
	return digest
}

function assertNoActiveCurlWorktrees(worktreeRoot: string): void {
	try {
		const info = fsSync.lstatSync(worktreeRoot)
		if (!info.isDirectory() || info.isSymbolicLink() ||
			(info.mode & 0o077) !== 0 ||
			(typeof process.getuid === "function" &&
				info.uid !== process.getuid())) {
			throw new Error("Curl worktree root is not owner-only")
		}
		const entries = fsSync.readdirSync(worktreeRoot)
		if (entries.some((entry) => entry.startsWith("curl-campaign-"))) {
			throw new Error("Curl campaign worktree remains; " +
				"no-call recovery is blocked")
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			throw error
		}
	}
}

function listRunningOpenShellSandboxes(): string[] {
	const result = spawnSync("docker",
		["--host", DOCKER_SOCKET, "ps", "-q", "--no-trunc",
			"--filter", "label=openshell.ai/isolation-role=sandbox"], {
			encoding: "utf8", timeout: 10_000,
			maxBuffer: 256 * 1024,
			env: { HOME: os.homedir(),
				PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" },
		})
	if (result.error || result.status !== 0) {
		throw new Error("could not verify running OpenShell " +
			"sandboxes for owner recovery")
	}
	const ids = (result.stdout ?? "").split(/\r?\n/).filter(Boolean)
	if (ids.length > 200 || ids.some((id) => !/^[a-f0-9]{64}$/i.test(id))) {
		throw new Error("running OpenShell sandbox list is invalid " +
			"or exceeds its bound")
	}
	return ids
}
