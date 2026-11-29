/**
 * Unit tests for issue #199 — opt-in webhook listener
 * (`src/watcher/webhook.ts`) plus the `--execution-provider docker` and
 * `--webhook-port` parsing in `src/watcher/cli.ts`.
 *
 * No network beyond loopback, no GitHub: HMAC vectors are computed
 * locally, deliveries go to a real HTTP server bound to 127.0.0.1 on an
 * ephemeral port, and the poller path is driven with an injected spawn +
 * a throwaway state dir. Plain assert-based, run via `npm test`.
 */

import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"

import { Logger } from "../../engine/logger.js"
import { parseWatchArgs } from "../cli.js"
import type { GhClient, GitHubIssue } from "../github.js"
import { loadWatcherState } from "../state.js"
import type { SweepResult, WatcherConfig, WatchResult } from "../watch.js"
import {
	createWatcherWebhookTrigger,
	DEFAULT_WEBHOOK_HOST,
	startWebhookServer,
	verifyWebhookSignature,
	WEBHOOK_ROUTE,
	webhookIssueForLabel,
} from "../webhook.js"
import { runMain } from "../../test-runner.js"

const SILENT = new Logger({ level: "silent" })
const SECRET = "test-webhook-secret"

function sign(raw: Buffer, secret = SECRET): string {
	const mac = createHmac("sha256", secret).update(raw).digest("hex")
	return `sha256=${mac}`
}

function labeledPayload(
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		action: "labeled",
		label: { name: "needs-agent" },
		issue: {
			number: 42,
			title: "Fix the thing",
			body: "please fix",
			labels: [{ name: "needs-agent" }],
			updated_at: "2026-08-01T00:00:00Z",
			html_url: "https://github.com/o/r/issues/42",
		},
		...overrides,
	}
}

// ─── Signature verification ─────────────────────────────────────────────────

async function testVerifyAcceptsValidSignature(): Promise<void> {
	const raw = Buffer.from(JSON.stringify(labeledPayload()), "utf-8")
	assert.equal(verifyWebhookSignature(raw, sign(raw), SECRET), true)
}

async function testVerifyRejectsBadSignature(): Promise<void> {
	const raw = Buffer.from(JSON.stringify(labeledPayload()), "utf-8")
	assert.equal(verifyWebhookSignature(raw, sign(raw, "wrong"), SECRET), false)
	assert.equal(verifyWebhookSignature(raw, null, SECRET), false)
	assert.equal(verifyWebhookSignature(raw, "", SECRET), false)
	assert.equal(
		verifyWebhookSignature(raw, "sha256=not-hex!!", SECRET),
		false,
	)
	assert.equal(verifyWebhookSignature(raw, "md5=abcdef", SECRET), false)
	assert.equal(
		verifyWebhookSignature(raw, "sha256=abcd", SECRET),
		false,
		"length mismatch fails, not throws",
	)
}

async function testVerifyRejectsTamperedBody(): Promise<void> {
	const raw = Buffer.from(JSON.stringify(labeledPayload()), "utf-8")
	const other = labeledPayload({ action: "opened" })
	const tampered = Buffer.from(JSON.stringify(other), "utf-8")
	assert.equal(verifyWebhookSignature(tampered, sign(raw), SECRET), false)
}

// ─── Payload mapping ────────────────────────────────────────────────────────

async function testPayloadMappingMatchingLabel(): Promise<void> {
	const issue = webhookIssueForLabel(labeledPayload(), "needs-agent")
	assert.ok(issue, "matching labeled delivery maps to an issue")
	assert.equal(issue!.number, 42)
	assert.equal(issue!.title, "Fix the thing")
	assert.deepEqual(issue!.labels, ["needs-agent"])
}

async function testPayloadMappingIgnoresNonMatching(): Promise<void> {
	const opened = labeledPayload({ action: "opened" })
	assert.equal(webhookIssueForLabel(opened, "needs-agent"), null)
	const other = labeledPayload({ label: { name: "other" } })
	assert.equal(webhookIssueForLabel(other, "needs-agent"), null)
	assert.equal(webhookIssueForLabel(null, "needs-agent"), null)
	assert.equal(webhookIssueForLabel("junk", "needs-agent"), null)
	const noIssue = { action: "labeled" }
	assert.equal(webhookIssueForLabel(noIssue, "needs-agent"), null)
}

// ─── CLI parsing ────────────────────────────────────────────────────────────

function watchArgs(extra: string[]): string[] {
	return ["--owner", "o", "--repo", "/tmp/x", "--label", "needs-agent", ...extra]
}

async function testParseDockerProvider(): Promise<void> {
	const { options, error } = parseWatchArgs(
		watchArgs(["--execution-provider", "docker"]),
	)
	assert.equal(error, undefined)
	assert.equal(options.executionProvider, "docker")

	const bad = parseWatchArgs(watchArgs(["--execution-provider", "k8s"]))
	assert.equal(
		bad.error,
		"--execution-provider must be local, openshell, or docker",
	)
}

async function testParseWebhookPort(): Promise<void> {
	const ok = parseWatchArgs(watchArgs(["--webhook-port", "8099"]))
	assert.equal(ok.error, undefined)
	assert.equal(ok.options.webhookPort, 8099)

	const zero = parseWatchArgs(watchArgs(["--webhook-port", "0"]))
	assert.match(zero.error ?? "", /--webhook-port requires a TCP port/)
	const huge = parseWatchArgs(watchArgs(["--webhook-port", "99999"]))
	assert.match(huge.error ?? "", /--webhook-port requires a TCP port/)
	const dry = parseWatchArgs(watchArgs(["--webhook-port", "8099", "--dry-run"]))
	assert.equal(dry.error, "--webhook-port cannot be combined with --dry-run")
	const once = parseWatchArgs(
		watchArgs(["--webhook-port", "8099", "--run-once"]),
	)
	assert.equal(
		once.error,
		"--webhook-port requires continuous mode (no --run-once)",
	)
}

async function testParseContainedDocker(): Promise<void> {
	const { error } = parseWatchArgs(
		watchArgs([
			"--security-profile",
			"contained",
			"--execution-provider",
			"docker",
		]),
	)
	assert.equal(
		error,
		"contained security profile cannot use the docker execution provider",
	)
}

// ─── Trigger: poller reuse (idempotency state + concurrency cap) ────────────

async function tmpRepo(): Promise<string> {
	return fs.mkdtemp(path.join(os.tmpdir(), "headlesscode-webhook-repo-"))
}

function issue(number: number): GitHubIssue {
	return {
		number,
		title: `issue ${number}`,
		body: `body of ${number}`,
		labels: ["needs-agent"],
		updated_at: "2026-08-01T00:00:00Z",
		html_url: `https://github.com/o/r/issues/${number}`,
	}
}

function failingListGh(): GhClient {
	return {
		listIssues: async () => {
			throw new Error("trigger must not poll the list endpoint")
		},
		getIssue: async () => {
			throw new Error("unexpected getIssue")
		},
		addLabel: async () => {
			throw new Error("unexpected addLabel")
		},
	}
}

async function testTriggerReusesPollerIdempotency(): Promise<void> {
	const repoRoot = await tmpRepo()
	try {
		const stateFile = path.join(repoRoot, ".worktrees", ".watcher-state.json")
		let spawnCalls = 0
		const base: WatcherConfig = {
			owner: "o",
			repo: "r",
			targetLabel: "needs-agent",
			token: "test-token",
			stateFile,
			repoRoot,
			maxPerSweep: 5,
			maxConcurrentSessions: 5,
			logger: SILENT,
			gh: failingListGh(),
			spawn: async () => {
				spawnCalls++
				return { ok: true, status: 0 }
			},
		}
		const trigger = createWatcherWebhookTrigger(base)

		const first = await trigger(issue(42))
		assert.equal(first.spawned, 1, "first delivery spawns")
		assert.equal(spawnCalls, 1)

		// The durable poller state now carries the issue as processed …
		const state = await loadWatcherState(stateFile)
		assert.equal(state.processed["42"]?.status, "done")

		// … so a duplicated at-least-once delivery is a no-op.
		const second = await trigger(issue(42))
		assert.equal(second.spawned, 0, "duplicate delivery does not respawn")
		assert.equal(spawnCalls, 1, "spawn ran exactly once")
	} finally {
		await fs.rm(repoRoot, { recursive: true, force: true })
	}
}

async function testTriggerHonorsConcurrencyCap(): Promise<void> {
	const repoRoot = await tmpRepo()
	try {
		let spawned = 0
		const base: WatcherConfig = {
			owner: "o",
			repo: "r",
			targetLabel: "needs-agent",
			token: "test-token",
			stateFile: path.join(repoRoot, ".worktrees", ".watcher-state.json"),
			repoRoot,
			maxPerSweep: 5,
			maxConcurrentSessions: 0,
			logger: SILENT,
			gh: failingListGh(),
			spawn: async () => {
				spawned++
				return { ok: true, status: 0 }
			},
		}
		const result = await createWatcherWebhookTrigger(base)(issue(7))
		assert.equal(spawned, 0, "a full cap defers the webhook issue")
		assert.equal(result.spawned, 0)
	} finally {
		await fs.rm(repoRoot, { recursive: true, force: true })
	}
}

// ─── HTTP server: one route, HMAC gate ──────────────────────────────────────

function sweepResult(spawned: number): SweepResult {
	return {
		issuesFound: 1,
		newIssues: 1,
		skipped: 0,
		spawned,
		deferred: 0,
		failures: 0,
		state: { processed: {} },
	}
}

interface PostResult {
	status: number
	body: Record<string, unknown>
}

async function post(
	port: number,
	route: string,
	raw: Buffer,
	signature?: string,
): Promise<PostResult> {
	const headers: Record<string, string> = { "content-type": "application/json" }
	if (signature !== undefined) {
		headers["x-hub-signature-256"] = signature
	}
	const res = await fetch(`http://127.0.0.1:${port}${route}`, {
		method: "POST",
		headers,
		body: raw,
	})
	const body = (await res.json()) as Record<string, unknown>
	return { status: res.status, body }
}

async function testServerDispatchAndGuards(): Promise<void> {
	const seen: number[] = []
	const server = await startWebhookServer({
		port: 0,
		secret: SECRET,
		targetLabel: "needs-agent",
		trigger: async (issue) => {
			seen.push(issue.number)
			const result: WatchResult = {
				sweeps: [sweepResult(1)],
				spawned: 1,
				exitCode: 0,
			}
			return result
		},
		logger: SILENT,
	})
	try {
		assert.equal(server.host, DEFAULT_WEBHOOK_HOST, "loopback bind by default")

		// Valid signed delivery dispatches through the trigger.
		const raw = Buffer.from(JSON.stringify(labeledPayload()), "utf-8")
		const ok = await post(server.port, WEBHOOK_ROUTE, raw, sign(raw))
		assert.equal(ok.status, 200)
		assert.equal(ok.body.ok, true)
		assert.equal(ok.body.spawned, 1)
		assert.deepEqual(seen, [42])

		// Wrong secret → 401, trigger never runs.
		const bad = await post(server.port, WEBHOOK_ROUTE, raw, sign(raw, "wrong"))
		assert.equal(bad.status, 401)
		assert.deepEqual(seen, [42], "rejected delivery never dispatches")

		// Missing signature → 401.
		const missing = await post(server.port, WEBHOOK_ROUTE, raw)
		assert.equal(missing.status, 401)

		// Signed but irrelevant (different label) → 200 ignored.
		const payload = labeledPayload({ label: { name: "other" } })
		const other = Buffer.from(JSON.stringify(payload), "utf-8")
		const ignored = await post(server.port, WEBHOOK_ROUTE, other, sign(other))
		assert.equal(ignored.status, 200)
		assert.equal(ignored.body.ignored, true)
		assert.deepEqual(seen, [42])

		// Unknown route → 404.
		const notFound = await post(server.port, "/hooks/other", raw, sign(raw))
		assert.equal(notFound.status, 404)

		// Valid signature over non-JSON bytes → 400.
		const junk = Buffer.from("not json{", "utf-8")
		const badJson = await post(server.port, WEBHOOK_ROUTE, junk, sign(junk))
		assert.equal(badJson.status, 400)
	} finally {
		await server.close()
	}
}

async function testServerRequiresSecret(): Promise<void> {
	const previous = process.env.HEADLESSCODE_WEBHOOK_SECRET
	try {
		delete process.env.HEADLESSCODE_WEBHOOK_SECRET
		await assert.rejects(
			() =>
				startWebhookServer({
					port: 0,
					targetLabel: "needs-agent",
					trigger: async () => ({ sweeps: [], spawned: 0, exitCode: 0 }),
				}),
			/HEADLESSCODE_WEBHOOK_SECRET/,
			"no secret anywhere fails closed",
		)
	} finally {
		if (previous !== undefined) {
			process.env.HEADLESSCODE_WEBHOOK_SECRET = previous
		}
	}
}

const tests: Array<[string, () => Promise<void>]> = [
	[
		"verifyWebhookSignature accepts a valid HMAC",
		testVerifyAcceptsValidSignature,
	],
	["verifyWebhookSignature rejects bad ones", testVerifyRejectsBadSignature],
	[
		"verifyWebhookSignature rejects a tampered body",
		testVerifyRejectsTamperedBody,
	],
	[
		"webhookIssueForLabel maps a matching event",
		testPayloadMappingMatchingLabel,
	],
	[
		"webhookIssueForLabel ignores non-matching ones",
		testPayloadMappingIgnoresNonMatching,
	],
	["parseWatchArgs accepts docker, rejects unknown", testParseDockerProvider],
	["parseWatchArgs validates --webhook-port", testParseWebhookPort],
	[
		"parseWatchArgs rejects explicit docker if contained",
		testParseContainedDocker,
	],
	["trigger reuses poller idempotency", testTriggerReusesPollerIdempotency],
	[
		"trigger honors the poller concurrency cap",
		testTriggerHonorsConcurrencyCap,
	],
	["server dispatches signed deliveries", testServerDispatchAndGuards],
	["server fails closed without a secret", testServerRequiresSecret],
]

runMain("watcher-webhook", tests)
