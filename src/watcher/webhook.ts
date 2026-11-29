/**
 * Phase 5.4 — opt-in GitHub webhook listener (issue #199).
 *
 * The poll loop stays the default: without `--webhook-port` nothing here
 * runs. With it, `watchMain` starts this listener ALONGSIDE the poll loop —
 * the webhook is the fast path, the poll is the reconciliation path. Both
 * funnel through the SAME `watchIssues` run-once sweep, so the state file
 * remains the single idempotency source of truth and the
 * maxConcurrentSessions cap is enforced identically for webhook-triggered
 * and poll-triggered spawns (webhooks are at-least-once: a duplicated
 * `issues.labeled` delivery is just another sweep that skips an already
 * processed issue — see docs/phase5-issue-watcher.md "Webhook upgrade path").
 *
 * Exactly one route: `POST /hooks/github`. Authenticity is HMAC-SHA256 over
 * the raw body (`X-Hub-Signature-256: sha256=<hex>`) against the
 * `HEADLESSCODE_WEBHOOK_SECRET` env secret, compared with a constant-time
 * compare. The secret never appears in logs, state files, or responses.
 */

import { createHmac, timingSafeEqual } from "node:crypto"
import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http"

import type { Logger } from "../engine/logger.js"
import { createGhClient, type GhClient, type GitHubIssue } from "./github.js"
import { watchIssues, type WatcherConfig, type WatchResult } from "./watch.js"

/** The only route this listener serves. */
export const WEBHOOK_ROUTE = "/hooks/github"

/**
 * Env var carrying the shared webhook secret (never a CLI flag:
 * command lines are visible via ps).
 */
export const WEBHOOK_SECRET_ENV = "HEADLESSCODE_WEBHOOK_SECRET"

/**
 * Default bind address: loopback only (a public URL is
 * the operator's reverse proxy to provide).
 */
export const DEFAULT_WEBHOOK_HOST = "127.0.0.1"

/**
 * Largest accepted delivery body (GitHub issues payloads
 * are ~10KB; this bounds abuse).
 */
const MAX_BODY_BYTES = 1_048_576

// ─── Signature verification ─────────────────────────────────────────────────

/**
 * Verify `X-Hub-Signature-256: sha256=<hex>` against `secret` with a
 * constant-time compare. False on a missing/malformed header, a hex/length
 * mismatch, or a wrong MAC — never throws.
 */
export function verifyWebhookSignature(
	rawBody: Buffer,
	signatureHeader: string | null | undefined,
	secret: string,
): boolean {
	if (!secret || !signatureHeader) {
		return false
	}
	const match = /^sha256=([0-9a-fA-F]+)$/.exec(signatureHeader.trim())
	if (!match) {
		return false
	}
	let actual: Buffer
	try {
		actual = Buffer.from(match[1], "hex")
	} catch {
		return false
	}
	const expected = createHmac("sha256", secret).update(rawBody).digest()
	if (actual.length !== expected.length) {
		return false
	}
	return timingSafeEqual(actual, expected)
}

// ─── Payload → poller issue ─────────────────────────────────────────────────

/**
 * Convert a GitHub `issues` webhook payload into the SAME `GitHubIssue`
 * shape the poll path hands to `splitIssues`, but ONLY when the delivery is
 * actionable: `action === "labeled"` AND the added label is the watcher's
 * target label. Everything else returns null (acknowledged, ignored).
 */
/** Label names from a GitHub `labels` array (objects or strings). */
function labelNames(labels: Array<unknown>): string[] {
	return labels
		.map((l) => (typeof l === "string" ? l : labelName(l)))
		.filter((l): l is string => typeof l === "string")
}

function labelName(value: unknown): unknown {
	if (value !== null && typeof value === "object") {
		return (value as Record<string, unknown>).name
	}
	return undefined
}

export function webhookIssueForLabel(

	payload: unknown,
	targetLabel: string,
): GitHubIssue | null {
	if (
		payload === null ||
		typeof payload !== "object" ||
		Array.isArray(payload)
	) {
		return null
	}
	const event = payload as Record<string, unknown>
	if (event.action !== "labeled") {
		return null
	}
	const label = event.label as Record<string, unknown> | undefined
	if (!label || label.name !== targetLabel) {
		return null
	}
	const raw = event.issue as Record<string, unknown> | undefined
	if (!raw || typeof raw !== "object") {
		return null
	}
	const number = Number(raw.number)
	if (!Number.isInteger(number) || number <= 0) {
		return null
	}
	const labels = Array.isArray(raw.labels)
		? labelNames(raw.labels as Array<unknown>)
		: []
	const issue: GitHubIssue = {
		number,
		title: typeof raw.title === "string" ? raw.title : `issue ${number}`,
		...(typeof raw.body === "string" ? { body: raw.body } : {}),
		labels,
		...(typeof raw.updated_at === "string" ? { updated_at: raw.updated_at } : {}),
		...(typeof raw.html_url === "string" ? { html_url: raw.html_url } : {}),
	}
	return issue
}

// ─── Poller reuse: the webhook is a thin trigger ────────────────────────────

function singleIssueClient(
	base: WatcherConfig,
	issue: GitHubIssue,
): GhClient {
	const fallback =
		base.gh ??
		createGhClient({ token: base.token, baseUrl: base.ghBaseUrl })
	return { ...fallback, listIssues: async () => [issue] }
}

/**
 * Build the delivery trigger: one `watchIssues` run-once sweep whose GitHub
 * client returns just the webhook issue. Idempotency state
 * (load/markProcessed/save), the maxPerSweep + maxConcurrentSessions caps,
 * spawn, and onBatch are ALL the poller's — zero duplicated logic. The
 * poll loop's abort signal is NOT inherited: a shutdown-initiated abort must
 * not instantly break an in-flight delivery (the server stops accepting new
 * ones via close() instead). `dryRun` IS inherited, so a dry-run base can
 * never spawn through this trigger.
 */
export function createWatcherWebhookTrigger(
	base: WatcherConfig,
): (issue: GitHubIssue) => Promise<WatchResult> {
	return (issue: GitHubIssue) => {
		const gh = singleIssueClient(base, issue)
		return watchIssues({ ...base, gh, runOnce: true, signal: undefined })
	}
}

// ─── HTTP listener (one route) ──────────────────────────────────────────────

export interface WebhookServerOptions {
	/** TCP port to listen on (required — the listener is opt-in). */
	port: number
	/** Bind address (default: 127.0.0.1 loopback). */
	host?: string
	/**
	 * Shared secret; defaults to $HEADLESSCODE_WEBHOOK_SECRET.
	 * Empty → throws (fail closed).
	 */
	secret?: string
	/**
	 * The watcher's target label (only matching
	 * `labeled` deliveries dispatch).
	 */
	targetLabel: string
	/** Dispatch one actionable issue (usually createWatcherWebhookTrigger). */
	trigger: (issue: GitHubIssue) => Promise<WatchResult>
	/** Optional logger for dispatch/ignore lines (never logs the secret). */
	logger?: Logger
}

export interface WebhookServer {
	host: string
	port: number
	close(): Promise<void>
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = []
		let size = 0
		let settled = false
		req.on("data", (chunk: Buffer) => {
			if (settled) {
				return
			}
			size += chunk.length
			if (size > maxBytes) {
				settled = true
				reject(new Error(`delivery body exceeds ${maxBytes} bytes`))
				return
			}
			chunks.push(chunk)
		})
		req.on("end", () => {
			if (!settled) {
				settled = true
				resolve(Buffer.concat(chunks))
			}
		})
		req.on("error", (error) => {
			if (!settled) {
				settled = true
				reject(error)
			}
		})
	})
}

function respond(
	res: ServerResponse,
	status: number,
	body: Record<string, unknown>,
): void {
	const text = JSON.stringify(body)
	res.writeHead(status, {
		"content-type": "application/json",
		"content-length": Buffer.byteLength(text),
	})
	res.end(text)
}

function resolveSecret(explicit?: string): string {
	const secret = explicit ?? process.env[WEBHOOK_SECRET_ENV] ?? ""
	if (!secret) {
		throw new Error(
			`webhook listener requires a shared secret: set ${WEBHOOK_SECRET_ENV}`,
		)
	}
	return secret
}

/**
 * Start the opt-in listener. Resolves once the socket is bound; `close()`
 * stops accepting deliveries and resolves when in-flight ones finish.
 * Deliveries are serialized through a promise chain so two concurrent
 * deliveries never interleave their state-file read/modify/write cycles.
 */
interface DeliveryDeps {
	secret: string
	targetLabel: string
	trigger: WebhookServerOptions["trigger"]
	logger: Logger | undefined
}

async function handleDelivery(
	req: IncomingMessage,
	res: ServerResponse,
	deps: DeliveryDeps,
): Promise<void> {
	const url = (req.url ?? "").split("?")[0]
	if (req.method !== "POST" || url !== WEBHOOK_ROUTE) {
		respond(res, 404, { ok: false, error: "not found" })
		return
	}
	let raw: Buffer
	try {
		raw = await readBody(req, MAX_BODY_BYTES)
	} catch {
		respond(res, 413, { ok: false, error: "delivery too large" })
		return
	}
	const signature = req.headers["x-hub-signature-256"]
	const header = Array.isArray(signature) ? signature[0] : signature
	if (!verifyWebhookSignature(raw, header ?? null, deps.secret)) {
		respond(res, 401, { ok: false, error: "invalid signature" })
		return
	}
	let payload: unknown
	try {
		payload = JSON.parse(raw.toString("utf-8"))
	} catch {
		respond(res, 400, { ok: false, error: "invalid JSON" })
		return
	}
	const issue = webhookIssueForLabel(payload, deps.targetLabel)
	if (!issue) {
		deps.logger?.info("webhook: delivery ignored (not labeled)", {})
		respond(res, 200, { ok: true, ignored: true })
		return
	}
	try {
		const result = await deps.trigger(issue)
		const spawned = result.sweeps.reduce((n, sweep) => n + sweep.spawned, 0)
		deps.logger?.info(
			`webhook: issue #${issue.number} swept (${spawned} spawned)`,
			{},
		)
		respond(res, 200, { ok: true, ignored: false, spawned })
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error)
		deps.logger?.error(`webhook: sweep #${issue.number} failed: ${reason}`, {})
		respond(res, 500, { ok: false, error: "sweep failed" })
	}
}

export async function startWebhookServer(
	options: WebhookServerOptions,
): Promise<WebhookServer> {
	const secret = resolveSecret(options.secret)
	const host = options.host ?? DEFAULT_WEBHOOK_HOST
	const deps: DeliveryDeps = {
		secret,
		targetLabel: options.targetLabel,
		trigger: options.trigger,
		logger: options.logger,
	}

	let chain: Promise<void> = Promise.resolve()
	const server: Server = createServer((req, res) => {
		const pending = chain.then(() => handleDelivery(req, res, deps))
		chain = pending.catch(() => undefined)
		pending.catch(() => undefined)
	})

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject)
		server.listen(options.port, host, () => {
			server.off("error", reject)
			resolve()
		})
	})
	const address = server.address()
	if (!address || typeof address === "string") {
		server.close()
		throw new Error("webhook listener bound to an unexpected address")
	}
	return {
		host,
		port: address.port,
		close: () =>
			new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()))
			}),
	}
}
