/**
 * Tests for src/dashboard/server.ts — the HTTP layer: live session events
 * (Phase 1/2) + pause/resume control endpoints (Phase 3). Plain assert-based
 * script (no test framework), run via `npm test` ->
 * `tsx src/dashboard/__tests__/server.test.ts`.
 *
 * Spins up a real dashboard server on an ephemeral port against a temp repo
 * with fixture events + usage files, then drives it with fetch (Node >= 18).
 */

import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

import { startDashboardServer, warnControlPlaneAuth } from "../server.js"
import type { Server } from "node:http"
import { eventsFilePath } from "../../engine/events.js"
import { runMain } from "../../test-runner.js"

async function tmpRepo(prefix = "hc-server-"): Promise<string> {
	return fs.mkdtemp(path.join(os.tmpdir(), prefix))
}

async function startServer(repo: string): Promise<{ server: Server; port: number }> {
	const server = await startDashboardServer({ port: 0, repo })
	const addr = server.address()
	const port = typeof addr === "object" && addr ? addr.port : 0
	return { server, port }
}

async function writeEventFile(repo: string, sessionId: string, lines: string[]): Promise<void> {
	const file = eventsFilePath(repo, sessionId)
	await fs.mkdir(path.dirname(file), { recursive: true })
	await fs.writeFile(file, lines.join("\n") + "\n", "utf-8")
}

function event(type: string, ts: string, extra: Record<string, unknown> = {}): string {
	return JSON.stringify({ ts, sessionId: "session-1", type, ...extra })
}

async function getJson(base: string, urlPath: string): Promise<{ status: number; body: unknown }> {
	const res = await fetch(base + urlPath)
	const text = await res.text()
	let body: unknown
	try {
		body = JSON.parse(text)
	} catch {
		body = text
	}
	return { status: res.status, body }
}

// ─── GET /api/session/:id/events ────────────────────────────────────────────

async function testEventsEndpointReturnsFeedWithNextOffset(): Promise<void> {
	const repo = await tmpRepo()
	try {
		await writeEventFile(repo, "session-1", [
			event("session_start", "2026-08-01T00:00:00.000Z"),
			event("tool_call", "2026-08-01T00:00:01.000Z", { tool: "read_file" }),
		])
		const { server, port } = await startServer(repo)
		try {
			const { status, body } = await getJson(`http://127.0.0.1:${port}`, "/api/session/session-1/events")
			assert.equal(status, 200)
			const data = body as { events: Array<{ type: string }>; nextOffset: number; sessionId: string }
			assert.equal(data.sessionId, "session-1")
			assert.equal(data.events.length, 2)
			assert.equal(data.events[0].type, "session_start")
			assert.equal(data.events[1].type, "tool_call")
			assert.ok(data.nextOffset > 0)
		} finally {
			server.close()
		}
	} finally {
		await fs.rm(repo, { recursive: true, force: true })
	}
}

async function testEventsEndpointIncrementalSince(): Promise<void> {
	const repo = await tmpRepo()
	try {
		const file = eventsFilePath(repo, "session-1")
		await writeEventFile(repo, "session-1", [event("session_start", "2026-08-01T00:00:00.000Z")])
		const { server, port } = await startServer(repo)
		try {
			const base = `http://127.0.0.1:${port}`
			const first = (await getJson(base, "/api/session/session-1/events")).body as { nextOffset: number }
			// Append a new event mid-poll (a live worker keeps writing).
			await fs.appendFile(file, event("tool_call", "2026-08-01T00:00:01.000Z", { tool: "write_to_file" }) + "\n", "utf-8")
			const second = (await getJson(base, `/api/session/session-1/events?since=${first.nextOffset}`)).body as {
				events: Array<{ type: string }>
			}
			assert.equal(second.events.length, 1)
			assert.equal(second.events[0].type, "tool_call")
		} finally {
			server.close()
		}
	} finally {
		await fs.rm(repo, { recursive: true, force: true })
	}
}

async function testEventsEndpointMissingRepoParam(): Promise<void> {
	const repo = await tmpRepo()
	try {
		// A server started WITHOUT --repo must require ?repo=<path>.
		const server = await startDashboardServer({ port: 0 })
		const addr = server.address()
		const port = typeof addr === "object" && addr ? addr.port : 0
		try {
			const { status } = await getJson(`http://127.0.0.1:${port}`, "/api/session/session-1/events")
			assert.equal(status, 400)
			// With ?repo= it works.
			const ok = await getJson(`http://127.0.0.1:${port}`, `/api/session/session-1/events?repo=${encodeURIComponent(repo)}`)
			assert.equal(ok.status, 200)
		} finally {
			server.close()
		}
	} finally {
		await fs.rm(repo, { recursive: true, force: true })
	}
}

async function testEventsEndpointMissingSessionIsEmpty(): Promise<void> {
	const repo = await tmpRepo()
	try {
		const { server, port } = await startServer(repo)
		try {
			const { status, body } = await getJson(`http://127.0.0.1:${port}`, "/api/session/nope/events")
			assert.equal(status, 200)
			assert.deepEqual((body as { events: unknown[] }).events, [])
		} finally {
			server.close()
		}
	} finally {
		await fs.rm(repo, { recursive: true, force: true })
	}
}

// ─── POST /api/session/:id/pause|resume (Phase 3) ───────────────────────────

async function testPauseResumeWriteRemoveMarker(): Promise<void> {
	const repo = await tmpRepo()
	try {
		// Session lives in a worktree (the orchestrator case).
		const wtRoot = path.join(repo, ".worktrees", "w1")
		await writeEventFile(wtRoot, "worker-session", [event("session_start", "2026-08-01T00:00:00.000Z")])
		const { server, port } = await startServer(repo)
		const base = `http://127.0.0.1:${port}`
		try {
			// Pause: writes .harness.pause-requested in the worktree.
			const pauseRes = await fetch(base + "/api/session/worker-session/pause", { method: "POST" })
			assert.equal(pauseRes.status, 200)
			const pauseBody = (await pauseRes.json()) as { ok: boolean; worktree: string }
			assert.equal(pauseBody.ok, true)
			assert.equal(pauseBody.worktree, ".worktrees/w1")
			const marker = path.join(wtRoot, ".harness.pause-requested")
			await fs.access(marker)
			const raw = await fs.readFile(marker, "utf-8")
			assert.ok(!Number.isNaN(Date.parse(raw.trim())), "marker holds an ISO timestamp")

			// Resume: removes it.
			const resumeRes = await fetch(base + "/api/session/worker-session/resume", { method: "POST" })
			assert.equal(resumeRes.status, 200)
			await assert.rejects(fs.access(marker), "pause marker must be removed on resume")
		} finally {
			server.close()
		}
	} finally {
		await fs.rm(repo, { recursive: true, force: true })
	}
}

async function testPauseUnknownSessionIs404(): Promise<void> {
	const repo = await tmpRepo()
	try {
		const { server, port } = await startServer(repo)
		try {
			const res = await fetch(`http://127.0.0.1:${port}/api/session/ghost/pause`, { method: "POST" })
			assert.equal(res.status, 404)
		} finally {
			server.close()
		}
	} finally {
		await fs.rm(repo, { recursive: true, force: true })
	}
}

// ─── POST /api/session/:id/message (mid-session message injection) ──────────

async function testMessageEndpointWritesMarker(): Promise<void> {
	const repo = await tmpRepo()
	try {
		// Session lives in a worktree (the orchestrator case) — the marker
		// must land in the worktree root, same as pause/resume/answer.
		const wtRoot = path.join(repo, ".worktrees", "w1")
		await writeEventFile(wtRoot, "worker-session", [event("session_start", "2026-08-01T00:00:00.000Z")])
		const { server, port } = await startServer(repo)
		const base = `http://127.0.0.1:${port}`
		try {
			const res = await fetch(base + "/api/session/worker-session/message", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ text: "  Wait — switch approach now.  " }),
			})
			assert.equal(res.status, 200)
			const body = (await res.json()) as { ok: boolean; worktree: string }
			assert.equal(body.ok, true)
			assert.equal(body.worktree, ".worktrees/w1")

			const marker = path.join(wtRoot, ".harness.inject-message")
			const parsed = JSON.parse(await fs.readFile(marker, "utf-8")) as { text?: unknown; injectedAt?: unknown }
			assert.equal(parsed.text, "Wait — switch approach now.", "the text is written trimmed")
			assert.equal(typeof parsed.injectedAt, "string", "marker carries an ISO injectedAt timestamp")
			assert.ok(!Number.isNaN(Date.parse(parsed.injectedAt as string)), "injectedAt must be a parseable ISO timestamp")
		} finally {
			server.close()
		}
	} finally {
		await fs.rm(repo, { recursive: true, force: true })
	}
}

async function testMessageEndpointValidatesAndRejectsUnknown(): Promise<void> {
	const repo = await tmpRepo()
	try {
		const { server, port } = await startServer(repo)
		const base = `http://127.0.0.1:${port}`
		try {
			// Unknown session -> 404.
			const unknown = await fetch(base + "/api/session/ghost/message", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ text: "hello" }),
			})
			assert.equal(unknown.status, 404)

			// Known session but missing/empty text -> 400.
			await writeEventFile(repo, "s1", [event("session_start", "2026-08-01T00:00:00.000Z")])
			const noText = await fetch(base + "/api/session/s1/message", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({}),
			})
			assert.equal(noText.status, 400)
			assert.match(String((await noText.json() as { error?: string }).error ?? ""), /missing or empty 'text'/i)

			// GET (not POST) -> 405 — a GET must never trigger an injection.
			const getRes = await fetch(base + "/api/session/s1/message")
			assert.equal(getRes.status, 405)

			// Invalid JSON -> 400.
			const badJsonRes = await fetch(base + "/api/session/s1/message", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{ not json",
			})
			assert.equal(badJsonRes.status, 400)

			// Nothing was written on any of the rejected paths.
			await assert.rejects(fs.access(path.join(repo, ".harness.inject-message")), "no marker may be written by rejected requests")
		} finally {
			server.close()
		}
	} finally {
		await fs.rm(repo, { recursive: true, force: true })
	}
}

/**
 * The message route sits under /api/session/*, so it inherits the SAME
 * optional bearer-token gate as pause/resume/answer/start.
 */
async function testMessageEndpointRespectsAuthGate(): Promise<void> {
	const repo = await tmpRepo()
	try {
		await writeEventFile(repo, "s1", [event("session_start", "2026-08-01T00:00:00.000Z")])
		const server = await startDashboardServer({ port: 0, repo, token: "sekret" })
		const addr = server.address()
		const port = typeof addr === "object" && addr ? addr.port : 0
		const base = `http://127.0.0.1:${port}`
		try {
			// Without the header -> 401, no marker written.
			const noAuth = await fetch(base + "/api/session/s1/message", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ text: "hello" }),
			})
			assert.equal(noAuth.status, 401)

			// With the right token -> 200 and the marker is written.
			const goodAuth = await fetch(base + "/api/session/s1/message", {
				method: "POST",
				headers: { "content-type": "application/json", authorization: "Bearer sekret" },
				body: JSON.stringify({ text: "hello" }),
			})
			assert.equal(goodAuth.status, 200)
			await fs.access(path.join(repo, ".harness.inject-message"))
		} finally {
			server.close()
		}
	} finally {
		await fs.rm(repo, { recursive: true, force: true })
	}
}

/**
 * Non-GET / non-POST methods to unrelated routes are still rejected: the
 * pause/resume POST routes are the ONLY non-GET routes the server accepts.
 */
async function testNonGetPostMethodsStillRejected(): Promise<void> {
	const repo = await tmpRepo()
	try {
		await writeEventFile(repo, "session-1", [event("session_start", "2026-08-01T00:00:00.000Z")])
		const { server, port } = await startServer(repo)
		const base = `http://127.0.0.1:${port}`
		try {
			// DELETE to the summary route -> 405.
			const del = await fetch(base + "/api/summary", { method: "DELETE" })
			assert.equal(del.status, 405)
			// PUT to the root -> 405.
			const put = await fetch(base + "/", { method: "PUT" })
			assert.equal(put.status, 405)
			// PATCH to the events route -> 405 (only GET is allowed there).
			const patch = await fetch(base + "/api/session/session-1/events", { method: "PATCH" })
			assert.equal(patch.status, 405)
			// GET to the pause route -> 405 (pause is POST-only — a GET must
			// never trigger a state change).
			const getPause = await fetch(base + "/api/session/session-1/pause")
			assert.equal(getPause.status, 405)
			// POST to an unrelated route -> 405.
			const postOther = await fetch(base + "/api/other", { method: "POST" })
			assert.equal(postOther.status, 405)
			// A still-valid GET still works.
			const ok = await getJson(base, "/api/session/session-1/events")
			assert.equal(ok.status, 200)
		} finally {
			server.close()
		}
	} finally {
		await fs.rm(repo, { recursive: true, force: true })
	}
}

// ─── Runner ──────────────────────────────────────────────────────────────────

/** Capture stderr written during fn(). */
function captureStderr(fn: () => void): string {
	let output = ""
	const orig = process.stderr.write.bind(process.stderr)
	const spy = ((chunk: unknown): boolean => {
		output += String(chunk)
		return true
	}) as typeof process.stderr.write
	process.stderr.write = spy
	try {
		fn()
		return output
	} finally {
		process.stderr.write = orig
	}
}

/** Capture stderr across an async fn(). */
async function captureStderrAsync(
	fn: () => Promise<void>,
): Promise<string> {
	let output = ""
	const orig = process.stderr.write.bind(process.stderr)
	const spy = ((chunk: unknown): boolean => {
		output += String(chunk)
		return true
	}) as typeof process.stderr.write
	process.stderr.write = spy
	try {
		await fn()
		return output
	} finally {
		process.stderr.write = orig
	}
}

function testWarnWithoutTokenNamesRiskAndLoopback(): void {
	const output = captureStderr(() => warnControlPlaneAuth({}))
	assert.match(output, /WARNING/)
	assert.match(output, /unauthenticated/)
	assert.match(output, /127\.0\.0\.1/)
	assert.match(output, /HEADLESSCODE_DASHBOARD_TOKEN/)
}

function testWarnWithTokenGatesWithoutLeaking(): void {
	const out = captureStderr(
		() => warnControlPlaneAuth({ token: "sekret-token-value" }))
	assert.match(out, /gated/)
	assert.ok(!out.includes("sekret-token-value"))
	assert.ok(!out.includes("WARNING"))
}

function testWarnEmptyStringCountsAsUnset(): void {
	// Compose ships the token as "" — cli.ts maps that to undefined,
	// so the empty string must take the warning path here too.
	const output = captureStderr(() => warnControlPlaneAuth({ token: "" }))
	assert.match(output, /WARNING/)
}

async function testStartupWithoutTokenWarns(): Promise<void> {
	const dir = await tmpRepo()
	const output = await captureStderrAsync(async () => {
		const { server, port } = await startServer(dir)
		try {
			const { status } = await getJson(
				`http://127.0.0.1:${port}`, "/api/summary")
			assert.ok(status === 200 || status === 500)
		} finally {
			server.close()
		}
	})
	await fs.rm(dir, { recursive: true, force: true })
	assert.match(output, /WARNING/)
	assert.match(output, /unauthenticated/)
}

async function testStartupWithTokenShowsGated(): Promise<void> {
	const repo = await tmpRepo()
	const output = await captureStderrAsync(async () => {
		const server = await startDashboardServer(
			{ port: 0, repo, token: "sekret" })
		server.close()
	})
	await fs.rm(repo, { recursive: true, force: true })
	assert.match(output, /gated/)
	assert.ok(!output.includes("sekret"))
}

const tests: Array<[string, () => void | Promise<void>]> = [
	["server: events feed", testEventsEndpointReturnsFeedWithNextOffset],
	["server: events incremental via since", testEventsEndpointIncrementalSince],
	["server: events require repo", testEventsEndpointMissingRepoParam],
	["server: unknown session feed", testEventsEndpointMissingSessionIsEmpty],
	["server: pause/resume marker", testPauseResumeWriteRemoveMarker],
	["server: pause unknown 404", testPauseUnknownSessionIs404],
	["server: POST /message writes marker", testMessageEndpointWritesMarker],
	["server: message validates", testMessageEndpointValidatesAndRejectsUnknown],
	["server: POST /message respects auth", testMessageEndpointRespectsAuthGate],
	["server: rejected methods 405", testNonGetPostMethodsStillRejected],
	["server: warn loopback", testWarnWithoutTokenNamesRiskAndLoopback],
	["server: warn no leak", testWarnWithTokenGatesWithoutLeaking],
	["server: empty-string token warns", testWarnEmptyStringCountsAsUnset],
	["server: startup without token warns", testStartupWithoutTokenWarns],
	["server: startup with token shows gated", testStartupWithTokenShowsGated],
]

runMain("dashboard server", tests)
