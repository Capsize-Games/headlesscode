import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs/promises"
import type { Stats } from "node:fs"
import * as path from "node:path"
import type { ClaimedRepositoryJob } from "./repository-campaigns.js"
import type {
	FleetRepositoryNoCallProof,
} from "../rsi/fleet-repository-budget-ledger.js"

export async function assertOwnerOnlyStat(
	stat: Stats, message: string,
): Promise<void> {
	if (!stat.isDirectory() && !stat.isFile()) {
		throw new Error(message)
	}
	if (stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 ||
		(typeof process.getuid === "function" &&
			stat.uid !== process.getuid())) {
		throw new Error(message)
	}
}

async function assertProofFileStat(
	info: Stats, message: string,
): Promise<void> {
	await assertOwnerOnlyStat(info, message)
	if (!info.isFile() || info.nlink !== 1 ||
		info.size > 8 * 1024) {
		throw new Error(message)
	}
}

async function assertProofBytesIntact(
	bytes: Buffer, digest: string,
): Promise<void> {
	if (bytes.byteLength > 8 * 1024) {
		throw new Error("no-call proof artifact exceeds its bound")
	}
	if (createHash("sha256").update(bytes).digest("hex") !== digest) {
		throw new Error("no-call proof artifact digest does not match")
	}
}

export async function readProofBytes(
	target: string, digest: string,
): Promise<Buffer> {
	await assertProofFileStat(await fs.lstat(target),
		"no-call proof artifact is unavailable")
	const handle = await fs.open(target, fs.constants.O_RDONLY |
		fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
	try {
		await assertProofFileStat(await handle.stat(),
			"no-call proof artifact changed while opening")
		const bytes = await handle.readFile()
		await assertProofBytesIntact(bytes, digest)
		return bytes
	} finally {
		await handle.close()
	}
}

export function parseProofRecord(
	bytes: Buffer,
): Record<string, unknown> {
	try {
		return JSON.parse(bytes.toString("utf8"))
	} catch {
		throw new Error("no-call proof artifact is malformed")
	}
}

export async function persistProof(
	storePath: string, claim: ClaimedRepositoryJob,
	proof: FleetRepositoryNoCallProof,
): Promise<string> {
	const parent = path.resolve(path.dirname(storePath))
	await assertOwnerOnlyStat(await fs.lstat(parent),
		"no-call proof parent is not owner-only")
	const directory = await openProofDirectory(parent)
	const record = { schemaVersion: 1, claimId: claim.claimId,
		epoch: claim.epoch, jobId: claim.job.id, proof }
	const bytes = Buffer.from(`${JSON.stringify(record)}\n`)
	if (bytes.byteLength > 8 * 1024) {
		throw new Error("no-call proof record exceeds its bound")
	}
	const digest = createHash("sha256").update(bytes).digest("hex")
	await writeProofAtomically(directory, claim, bytes, digest)
	return digest
}

async function openProofDirectory(parent: string): Promise<string> {
	const directory = path.join(parent, "no-call-proofs")
	await fs.mkdir(directory, { mode: 0o700 }).catch(
		(error: NodeJS.ErrnoException) => {
			if (error.code !== "EEXIST") throw error
		})
	await assertOwnerOnlyStat(await fs.lstat(directory),
		"no-call proof directory is not owner-only")
	return directory
}

async function writeProofAtomically(
	directory: string, claim: ClaimedRepositoryJob,
	bytes: Buffer, digest: string,
): Promise<void> {
	const target = path.join(directory,
		`${claim.job.id}-${claim.claimId}-${claim.epoch}-${digest}.json`)
	const temporary = path.join(directory,
		`.${claim.job.id}.${randomUUID()}.tmp`)
	const handle = await fs.open(temporary, fs.constants.O_WRONLY |
		fs.constants.O_CREAT | fs.constants.O_EXCL |
		fs.constants.O_NOFOLLOW, 0o600)
	try {
		await handle.chmod(0o600)
		await handle.writeFile(bytes)
		await handle.sync()
	} finally {
		await handle.close()
	}
	await linkProofAtomically(temporary, target, digest)
}

async function linkProofAtomically(
	temporary: string, target: string, digest: string,
): Promise<void> {
	try {
		await fs.link(temporary, target)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
			throw error
		}
		const existing = await fs.readFile(target)
		if (createHash("sha256").update(existing).digest("hex") !==
			digest) {
			throw new Error("existing no-call proof artifact conflicts")
		}
	} finally {
		await fs.unlink(temporary).catch(() => undefined)
	}
}
