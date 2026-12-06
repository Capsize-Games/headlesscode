/**
 * Tests for the browser control-plane launch + answer endpoints
 * (src/dashboard/session-launch.ts + the HTTP wrappers in server.ts):
 *
 *  1. POST /api/session/start spawns a DETACHED background process — the
 *     endpoint returns before the spawned process finishes (proving it's
 *     genuinely non-blocking), and a tiny fake script stands in for the real
 *     CLI so the test is fast and deterministic.
 *  2. A malformed body (missing task) is rejected clearly.
 *  3. POST /api/session/:id/answer writes the exact marker content a real
 *     `ask_followup_question` call waiting on it would accept — proven by a
 *     round-trip: write the answer via the endpoint, then run the existing
 *     decision-escalation logic (createHeadlessExecutor) against it and
 *     confirm it unblocks.
 *
 * Plain assert-based script (no test framework), run via `npm test` ->
 * `tsx src/dashboard/__tests__/session-launch.test.ts`.
 */

import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

import { startDashboardServer } from "../server.js"
import type { Server } from "node:http"
import { execFileSync } from "node:child_process"
import { createHeadlessExecutor } from "../../tools/executor.js"
import { eventsFilePath } from "../../engine/events.js"
import {
	acquireSessionLock,
	DECISION_MARKERS,
	DEFAULT_LAUNCH_MODE,
	ensureWorktree,
	findIdempotentStart,
	IDEMPOTENCY_MAX_ENTRIES,
	readIdempotencyMap,
	recordIdempotentStart,
	releaseSessionLock,
	replayIdempotentStart,
	sessionLockDisabled,
	sessionLockPath,
	SESSION_LOCK_DISABLE_ENV,
	validateSessionStartBody,
} from "../session-launch.js"
import { runMain } from "../../test-runner.js"

async function tmpRepo(prefix = "hc-launch-"): Promise<string> {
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

async function postJson(
	base: string,
	urlPath: string,
	payload: unknown,
): Promise<{ status: number; body: unknown }> {
	const res = await fetch(base + urlPath, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(payload),
	})
	const text = await res.text()
	let body: unknown
	try {
		body = JSON.parse(text)
	} catch {
		body = text
	}
	return { status: res.status, body }
}

// ─── validateSessionStartBody (pure) ────────────────────────────────────────

async function testValidateBodyRejectsMalformed(): Promise<void> {
	assert.match(validateSessionStartBody(null) ?? "", /must be a JSON object/i)
	assert.match(validateSessionStartBody([]) ?? "", /must be a JSON object/i)
	assert.match(validateSessionStartBody({}) ?? "", /missing or empty 'task'/i)
	assert.match(validateSessionStartBody({ task: "   " }) ?? "", /missing or empty 'task'/i)
	assert.match(validateSessionStartBody({ task: "x", repo: 42 }) ?? "", /'repo' must be a non-empty string/i)
	assert.match(validateSessionStartBody({ task: "x", mode: "" }) ?? "", /'mode' must be a non-empty string/i)
	assert.match(
		validateSessionStartBody({ task: "x", model: "bad model" }) ?? "",
		/valid identifier/i,
	)
	assert.match(
		validateSessionStartBody({ task: "x", model: "m".repeat(256) }) ?? "",
		/255 characters/i,
	)
	// Valid bodies pass.
	assert.equal(validateSessionStartBody({ task: "do the thing" }), undefined)
	assert.equal(validateSessionStartBody({ task: "x", repo: "/tmp/r", mode: "code" }), undefined)
	assert.equal(validateSessionStartBody({ task: "x", idempotencyKey: "key-1" }), undefined)
	// idempotencyKey is optional but must be a non-empty string when present.
	assert.match(validateSessionStartBody({ task: "x", idempotencyKey: "" }) ?? "", /'idempotencyKey' must be a non-empty string/i)
	assert.match(
		validateSessionStartBody({ task: "x", idempotencyKey: 42 }) ?? "",
		/'idempotencyKey' must be a non-empty string/i,
	)
}

// ─── POST /api/session/start (detached + validation) ───────────────────────

/**
 * The fake "CLI" script: writes its PID + a marker file, then sleeps briefly
 * before exiting. The test asserts the endpoint returned BEFORE the marker
 * file existed and the process was still running shortly after the response —
 * proving the endpoint truly detached (spawn + unref), not awaited.
 */
async function makeFakeCli(): Promise<{
	dir: string
	script: string
	marker: string
	argvMarker: string
}> {
	const dir = await tmpRepo("hc-launch-fakecli-")
	const script = path.join(dir, "fake-cli.mjs")
	const marker = path.join(dir, "started.marker")
	const argvMarker = path.join(dir, "argv.marker")
	await fs.writeFile(
		script,
		`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, process.pid.toString(), "utf-8");
writeFileSync(
	${JSON.stringify(argvMarker)},
	JSON.stringify(process.argv.slice(2)),
	"utf-8",
);
await new Promise((r) => setTimeout(r, 5000));
`,
		"utf-8",
	)
	return { dir, script, marker, argvMarker }
}

async function testStartSpawnsDetachedProcess(): Promise<void> {
	const repo = await tmpRepo()
	const fake = await makeFakeCli()
	try {
		// Start the dashboard server with the fake CLI injected, so the HTTP
		// endpoint itself is what spawns (not a direct launchSession call).
		const server = await startDashboardServer({
			port: 0,
			repo,
			cli: `node ${fake.script}`,
			repoRoot: fake.dir,
		})
		const addr = server.address()
		const port = typeof addr === "object" && addr ? addr.port : 0
		const base = `http://127.0.0.1:${port}`
		try {
			const start = Date.now()
			const res = await postJson(base, "/api/session/start", { task: "hello", mode: "code" })
			const elapsed = Date.now() - start
			// The fake sleeps 5s — the endpoint MUST have returned way earlier
			// (proving it's genuinely detached/non-blocking, not awaited).
			assert.ok(elapsed < 3000, `launch must be non-blocking (took ${elapsed}ms)`)
			assert.equal(res.status, 200)
			const launched = res.body as { sessionId: string; pid: number; mode: string }
			assert.ok(launched.sessionId && launched.sessionId.length > 0, "sessionId must be returned")
			assert.equal(launched.mode, "code")

			// The child really is running detached: give it a moment, then
			// assert its marker file exists and the PID is alive.
			await sleep(300)
			const pidRaw = await fs.readFile(fake.marker, "utf-8")
			const pid = Number(pidRaw)
			assert.ok(Number.isInteger(pid) && pid > 0, `expected a real child pid, got ${pidRaw}`)
			// The process must still be alive after the endpoint returned (it
			// sleeps 5s) — i.e. NOT reaped when the request resolved.
			let alive = true
			try {
				process.kill(pid, 0)
			} catch {
				alive = false
			}
			assert.ok(alive, "spawned session must still be running after the request resolved (detached)")

			// It also must be a DIFFERENT process from the test runner.
			assert.notEqual(pid, process.pid)
		} finally {
			server.close()
		}
	} finally {
		// Clean up the spawned child (it may still be sleeping).
		try {
			const pidRaw = await fs.readFile(fake.marker, "utf-8")
			process.kill(Number(pidRaw), "SIGKILL")
		} catch {
			// already gone
		}
		await fs.rm(fake.dir, { recursive: true, force: true })
		await fs.rm(repo, { recursive: true, force: true })
	}
}

async function testStartHttpEndpointValidatesAndSpawns(): Promise<void> {
	const repo = await tmpRepo()
	const fake = await makeFakeCli()
	try {
		const server = await startDashboardServer({
			port: 0,
			repo,
			cli: `node ${fake.script}`,
			repoRoot: fake.dir,
		})
		const addr = server.address()
		const port = typeof addr === "object" && addr ? addr.port : 0
		const base = `http://127.0.0.1:${port}`
		try {
			// Missing task -> clear 400, nothing spawned.
			const bad = await postJson(base, "/api/session/start", { mode: "code" })
			assert.equal(bad.status, 400)
			assert.match(String((bad.body as { error?: string }).error ?? ""), /missing or empty 'task'/i)
			const badModel = await postJson(base, "/api/session/start", {
				task: "do work", model: "bad model",
			})
			assert.equal(badModel.status, 400)

			// Invalid JSON body -> 400.
			const badJsonRes = await fetch(base + "/api/session/start", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{ not json",
			})
			assert.equal(badJsonRes.status, 400)

			// GET to the launch route -> 405 (a GET must never trigger a launch).
			const getStart = await fetch(base + "/api/session/start")
			assert.equal(getStart.status, 405)

			// Valid -> 200 with a sessionId + pid, and the fake's marker file
			// gets written (proving the child really was spawned).
			const ok = await postJson(base, "/api/session/start", {
				task: "do work", mode: "code", model: "provider/model-v1:latest",
			})
			assert.equal(ok.status, 200)
			const body = ok.body as { sessionId: string; pid: number }
			assert.ok(typeof body.sessionId === "string" && body.sessionId.length > 0)
			assert.ok(Number.isInteger(body.pid) && body.pid > 0)
			await sleep(300)
			await fs.access(fake.marker)
			const argv = JSON.parse(await fs.readFile(fake.argvMarker, "utf-8")) as string[]
			const modelIndex = argv.indexOf("--model")
			assert.ok(modelIndex >= 0, "selected model must reach the spawned CLI")
			assert.equal(argv[modelIndex + 1], "provider/model-v1:latest")
		} finally {
			server.close()
		}
	} finally {
		try {
			const pidRaw = await fs.readFile(fake.marker, "utf-8")
			process.kill(Number(pidRaw), "SIGKILL")
		} catch {
			// already gone
		}
		await fs.rm(fake.dir, { recursive: true, force: true })
		await fs.rm(repo, { recursive: true, force: true })
	}
}

// ─── POST /api/session/:id/answer (round-trip with real escalation) ────────

async function testAnswerRoundTripUnblocksRealEscalation(): Promise<void> {
	const repo = await tmpRepo()
	try {
		// A session whose events feed exists in a WORKTREE (the orchestrator
		// case) — the answer must land in the worktree root, not the repo root.
		const wtRoot = path.join(repo, ".worktrees", "w1")
		await writeEventFile(wtRoot, "worker-session", [
			event("session_start", "2026-08-01T00:00:00.000Z"),
			event("decision_blocked", "2026-08-01T00:00:05.000Z", { question: "Which config file should I edit?" }),
		])

		const { server, port } = await startServer(repo)
		const base = `http://127.0.0.1:${port}`
		try {
			// 1. Start a REAL ask_followup_question escalation against the
			//    worktree (the existing decision-escalation logic from
			//    src/tools/executor.ts — short poll so the test is fast).
			const executor = createHeadlessExecutor(wtRoot, {
				decisionTimeoutMs: 10_000,
				decisionPollIntervalMs: 25,
			})
			const execPromise = executor.execute("ask_followup_question", {
				question: "Which config file should I edit?",
				follow_up: [{ text: "./src/frontend-config.json", mode: null }],
			})

			// Give the handler a moment to write .harness.needs-decision.
			await sleep(80)
			await fs.access(path.join(wtRoot, DECISION_MARKERS.needsDecision))

			// 2. Answer via the HTTP endpoint (POST /api/session/:id/answer).
			const res = await postJson(base, "/api/session/worker-session/answer", {
				answer: "Use ./src/frontend-config.json",
			})
			assert.equal(res.status, 200)
			assert.equal((res.body as { ok: boolean }).ok, true)

			// 3. The escalation must unblock with the answer as a NON-error
			//    result — proving the endpoint writes exactly what a real
			//    ask_followup_question accepts.
			const result = await execPromise
			assert.equal(result.isError, false, "a real answer must be a NON-error tool result")
			assert.match(result.content, /Use \.\/src\/frontend-config\.json/)
			assert.equal((res.body as { worktree: string }).worktree, ".worktrees/w1")
		} finally {
			server.close()
		}
	} finally {
		await fs.rm(repo, { recursive: true, force: true })
	}
}

async function testAnswerValidatesAndRejectsUnknown(): Promise<void> {
	const repo = await tmpRepo()
	try {
		const { server, port } = await startServer(repo)
		const base = `http://127.0.0.1:${port}`
		try {
			// Unknown session -> 404.
			const unknown = await postJson(base, "/api/session/ghost/answer", { answer: "x" })
			assert.equal(unknown.status, 404)

			// Known session but missing/empty answer -> 400.
			await writeEventFile(repo, "s1", [event("session_start", "2026-08-01T00:00:00.000Z")])
			const noAnswer = await postJson(base, "/api/session/s1/answer", {})
			assert.equal(noAnswer.status, 400)
			assert.match(String((noAnswer.body as { error?: string }).error ?? ""), /missing or empty 'answer'/i)

			// GET (not POST) -> 405.
			const getRes = await fetch(base + "/api/session/s1/answer")
			assert.equal(getRes.status, 405)

			// Invalid JSON -> 400.
			const badJsonRes = await fetch(base + "/api/session/s1/answer", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{ not json",
			})
			assert.equal(badJsonRes.status, 400)
		} finally {
			server.close()
		}
	} finally {
		await fs.rm(repo, { recursive: true, force: true })
	}
}

// GET to the launch route must be 405 — a GET must never trigger a launch.
// ─── GET /api/modes (mode selector) ─────────────────────────────────────────

async function testModesEndpointReturnsMergedModes(): Promise<void> {
	const repo = await tmpRepo()
	try {
		// A project .roomodes with one custom mode (mirrors the fixture shape).
		await fs.mkdir(path.join(repo, ".roo"), { recursive: true })
		await fs.writeFile(
			path.join(repo, ".roomodes"),
			"customModes:\n  - slug: issue-fixer\n    name: Issue Fixer\n    description: fix it\n    roleDefinition: you fix issues\n    groups:\n      - read\n      - edit\n      - command\n",
			"utf-8",
		)
		const { server, port } = await startServer(repo)
		try {
			const res = await fetch(`http://127.0.0.1:${port}/api/modes`)
			assert.equal(res.status, 200)
			const body = (await res.json()) as { modes: Array<{ slug: string }> }
			const slugs = body.modes.map((m) => m.slug)
			// The project's own mode is present.
			assert.ok(slugs.includes("issue-fixer"), "project .roomodes mode must appear")
		} finally {
			server.close()
		}
	} finally {
		await fs.rm(repo, { recursive: true, force: true })
	}
}

async function testModesEndpointRequiresRepo(): Promise<void> {
	const server = await startDashboardServer({ port: 0 })
	const addr = server.address()
	const port = typeof addr === "object" && addr ? addr.port : 0
	try {
		const res = await fetch(`http://127.0.0.1:${port}/api/modes`)
		assert.equal(res.status, 400)
	} finally {
		server.close()
	}
}

// ─── Optional bearer token hook ─────────────────────────────────────────────

async function testTokenGatesControlPlanePosts(): Promise<void> {
	const repo = await tmpRepo()
	// Inject the fake CLI (like the spawn tests above): without it, the
	// good-auth POST below launches a REAL detached session
	// (`--task x --mode multi-agent-orchestrator-headless`) that the test
	// never reaps — every suite run leaked one live orchestrator burning
	// real LLM tokens until it blocked on .harness.needs-decision forever.
	const fake = await makeFakeCli()
	try {
		const server = await startDashboardServer({
			port: 0,
			repo,
			token: "sekret",
			cli: `node ${fake.script}`,
			repoRoot: fake.dir,
		})
		const addr = server.address()
		const port = typeof addr === "object" && addr ? addr.port : 0
		const base = `http://127.0.0.1:${port}`
		try {
			// Without the header -> 401.
			const noAuth = await postJson(base, "/api/session/start", { task: "x" })
			assert.equal(noAuth.status, 401)

			// With the wrong token -> 401.
			const badAuth = await fetch(base + "/api/session/start", {
				method: "POST",
				headers: { "content-type": "application/json", authorization: "Bearer wrong" },
				body: JSON.stringify({ task: "x" }),
			})
			assert.equal(badAuth.status, 401)

			// With the right token -> passes validation (200, missing task
			// would be a 400 — meaning the token gate let it through).
			const goodAuth = await fetch(base + "/api/session/start", {
				method: "POST",
				headers: { "content-type": "application/json", authorization: "Bearer sekret" },
				body: JSON.stringify({ task: "x" }),
			})
			assert.equal(goodAuth.status, 200)
			// The launch went to the FAKE cli (not a real session): its
			// marker file proves the child that spawned was ours.
			await sleep(300)
			await fs.access(fake.marker)

			// All /api/* routes are gated when token is set.
			const getEvents = await fetch(base + "/api/session/nope/events")
			assert.equal(getEvents.status, 401)
			const getEventsAuthed = await fetch(
				base + "/api/session/nope/events",
				{ headers: { authorization: "Bearer sekret" } },
			)
			assert.equal(getEventsAuthed.status, 200)
		} finally {
			server.close()
		}
	} finally {
		try {
			const pidRaw = await fs.readFile(fake.marker, "utf-8")
			process.kill(Number(pidRaw), "SIGKILL")
		} catch {
			// already gone (the 401 paths spawn nothing)
		}
		await fs.rm(fake.dir, { recursive: true, force: true })
		await fs.rm(repo, { recursive: true, force: true })
	}
}

// ─── Idempotent start: bounded disk map (issue #191, pure) ─────────────────

async function testIdempotencyMapRoundTripAndReplay(): Promise<void> {
	const repo = await tmpRepo("hc-idem-")
	try {
		assert.equal(findIdempotentStart(repo, "k"), undefined, "empty map reads as no entry")
		recordIdempotentStart(repo, {
			key: "k",
			task: "do the thing",
			mode: DEFAULT_LAUNCH_MODE,
			repo,
			sessionId: "s-1",
			pid: 1234,
			workspace: repo,
		})
		const found = findIdempotentStart(repo, "k")
		assert.equal(found?.sessionId, "s-1")
		// Same key + same payload replays; different task/mode/repo conflicts.
		const same = replayIdempotentStart(repo, "k", "do the thing", DEFAULT_LAUNCH_MODE)
		assert.equal(same.conflict, false)
		assert.equal(same.entry?.sessionId, "s-1")
		assert.equal(replayIdempotentStart(repo, "k", "other task", DEFAULT_LAUNCH_MODE).conflict, true)
		assert.equal(replayIdempotentStart(repo, "k", "do the thing", "code").conflict, true)
		assert.equal(replayIdempotentStart(repo, "missing", "do the thing", DEFAULT_LAUNCH_MODE).conflict, false)
		// Re-recording the same key replaces the receipt (latest wins).
		recordIdempotentStart(repo, {
			key: "k",
			task: "do the thing",
			mode: DEFAULT_LAUNCH_MODE,
			repo,
			sessionId: "s-2",
			pid: 1235,
			workspace: repo,
		})
		assert.equal(findIdempotentStart(repo, "k")?.sessionId, "s-2")
		assert.equal(readIdempotencyMap(repo).length, 1, "re-record must not duplicate the key")
	} finally {
		await fs.rm(repo, { recursive: true, force: true })
	}
}

async function testIdempotencyMapIsBoundedAndTolerant(): Promise<void> {
	const repo = await tmpRepo("hc-idem-bound-")
	try {
		for (let i = 0; i < IDEMPOTENCY_MAX_ENTRIES + 5; i++) {
			recordIdempotentStart(repo, {
				key: `k-${i}`,
				task: `task ${i}`,
				mode: DEFAULT_LAUNCH_MODE,
				repo,
				sessionId: `s-${i}`,
				pid: i,
				workspace: repo,
			})
		}
		const entries = readIdempotencyMap(repo)
		assert.equal(entries.length, IDEMPOTENCY_MAX_ENTRIES, "map must be capped")
		assert.equal(findIdempotentStart(repo, "k-0"), undefined, "oldest entries evict first")
		assert.ok(findIdempotentStart(repo, `k-${IDEMPOTENCY_MAX_ENTRIES + 4}`), "newest entry survives")
		// A corrupt file reads as empty and gets rewritten on next record.
		await fs.writeFile(
			path.join(repo, ".headlesscode", "session-start-idempotency.json"),
			"{ not json",
			"utf-8",
		)
		assert.deepEqual(readIdempotencyMap(repo), [])
		recordIdempotentStart(repo, {
			key: "after-corrupt",
			task: "t",
			mode: DEFAULT_LAUNCH_MODE,
			repo,
			sessionId: "s",
			pid: 1,
			workspace: repo,
		})
		assert.equal(findIdempotentStart(repo, "after-corrupt")?.sessionId, "s")
	} finally {
		await fs.rm(repo, { recursive: true, force: true })
	}
}

// ─── Cooperative session lock (issue #189, pure) ────────────────────────────

async function testSessionLockAcquireRelease(): Promise<void> {
	const ws = await tmpRepo("hc-lock-")
	try {
		assert.equal(acquireSessionLock(ws).acquired, true, "first acquire wins")
		const second = acquireSessionLock(ws)
		assert.equal(second.acquired, false, "lock is held while acquired")
		assert.equal(second.holderPid, process.pid)
		assert.equal(releaseSessionLock(ws), true, "owner releases")
		assert.equal(releaseSessionLock(ws), false, "double release reports false")
		assert.equal(acquireSessionLock(ws, "s-1").acquired, true, "re-acquire after release")
		assert.equal(releaseSessionLock(ws), true)
	} finally {
		await fs.rm(ws, { recursive: true, force: true })
	}
}

async function testSessionLockStaleReclaimAndForeignHold(): Promise<void> {
	const ws = await tmpRepo("hc-lock-stale-")
	try {
		// A lock naming a dead pid is stale and gets reclaimed.
		await fs.mkdir(path.dirname(sessionLockPath(ws)), { recursive: true })
		await fs.writeFile(
			sessionLockPath(ws),
			JSON.stringify({ pid: 999999999, startedAt: "2020-01-01T00:00:00.000Z" }) + "\n",
			"utf-8",
		)
		const reclaimed = acquireSessionLock(ws)
		assert.equal(reclaimed.acquired, true, "stale lock must be reclaimed")
		assert.equal(releaseSessionLock(ws), true)
		// Garbage content is equally reclaimable (not a lock we can honor).
		await fs.writeFile(sessionLockPath(ws), "not json at all", "utf-8")
		assert.equal(acquireSessionLock(ws).acquired, true, "unparseable lock must be reclaimed")
		assert.equal(releaseSessionLock(ws), true)
		// Releasing a lock this process does not hold is a no-op.
		await fs.writeFile(
			sessionLockPath(ws),
			JSON.stringify({ pid: 999999999, startedAt: "2020-01-01T00:00:00.000Z" }) + "\n",
			"utf-8",
		)
		assert.equal(releaseSessionLock(ws), false, "must not remove another holder's lock")
		assert.ok((await fs.stat(sessionLockPath(ws))).isFile(), "foreign lock file must survive")
	} finally {
		await fs.rm(ws, { recursive: true, force: true })
	}
}

async function testSessionLockOptOut(): Promise<void> {
	const prev = process.env[SESSION_LOCK_DISABLE_ENV]
	try {
		delete process.env[SESSION_LOCK_DISABLE_ENV]
		assert.equal(sessionLockDisabled(), false, "lock is on by default")
		process.env[SESSION_LOCK_DISABLE_ENV] = "1"
		assert.equal(sessionLockDisabled(), true, "any value opts out")
	} finally {
		if (prev === undefined) {
			delete process.env[SESSION_LOCK_DISABLE_ENV]
		} else {
			process.env[SESSION_LOCK_DISABLE_ENV] = prev
		}
	}
}

// ─── POST /api/session/start idempotency over HTTP (issue #191) ─────────────

async function testStartIdempotencyReplaysWithoutSpawn(): Promise<void> {
	const repo = await tmpRepo()
	const fake = await makeFakeCli()
	const spawned: number[] = []
	try {
		const server = await startDashboardServer({ port: 0, repo, cli: `node ${fake.script}`, repoRoot: fake.dir })
		const addr = server.address()
		const port = typeof addr === "object" && addr ? addr.port : 0
		const base = `http://127.0.0.1:${port}`
		try {
			const first = await postJson(base, "/api/session/start", { task: "idem work", idempotencyKey: "k-1" })
			assert.equal(first.status, 200)
			const launched = first.body as { sessionId: string; pid: number }
			spawned.push(launched.pid)
			await sleep(300)
			await fs.access(fake.marker)
			// Same key + same payload replays the SAME launch without spawning.
			await fs.rm(fake.marker, { force: true })
			const replay = await postJson(base, "/api/session/start", { task: "idem work", idempotencyKey: "k-1" })
			assert.equal(replay.status, 200)
			assert.equal((replay.body as { sessionId: string }).sessionId, launched.sessionId)
			await sleep(300)
			let markerGone = false
			try {
				await fs.access(fake.marker)
			} catch {
				markerGone = true
			}
			assert.ok(markerGone, "replay must not spawn a second process")
			// Same key + different payload is a 409.
			const conflict = await postJson(base, "/api/session/start", {
				task: "different work",
				idempotencyKey: "k-1",
			})
			assert.equal(conflict.status, 409)
			assert.match(String((conflict.body as { error?: string }).error ?? ""), /idempotencyKey/i)
			// Absent key = today: a fresh spawn with a fresh session id.
			const fresh = await postJson(base, "/api/session/start", { task: "idem work" })
			assert.equal(fresh.status, 200)
			assert.notEqual((fresh.body as { sessionId: string }).sessionId, launched.sessionId)
			spawned.push((fresh.body as { pid: number }).pid)
		} finally {
			server.close()
		}
	} finally {
		for (const pid of spawned) {
			try {
				process.kill(pid, "SIGKILL")
			} catch {
				// already gone
			}
		}
		await fs.rm(fake.dir, { recursive: true, force: true })
		await fs.rm(repo, { recursive: true, force: true })
	}
}

// ─── POST /api/session/start lock contention over HTTP (issue #189) ────────

async function testStartRefusesWhileLockHeld(): Promise<void> {
	const repo = await tmpRepo()
	const fake = await makeFakeCli()
	let spawnedPid = 0
	try {
		const server = await startDashboardServer({ port: 0, repo, cli: `node ${fake.script}`, repoRoot: fake.dir })
		const addr = server.address()
		const port = typeof addr === "object" && addr ? addr.port : 0
		const base = `http://127.0.0.1:${port}`
		try {
			// A live holder (this same process's pid) blocks the start.
			await fs.mkdir(path.dirname(sessionLockPath(repo)), { recursive: true })
			await fs.writeFile(
				sessionLockPath(repo),
				JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + "\n",
				"utf-8",
			)
			const busy = await postJson(base, "/api/session/start", { task: "x" })
			assert.equal(busy.status, 409)
			assert.match(String((busy.body as { error?: string }).error ?? ""), /busy/i)
			// A stale holder (dead pid) is reclaimed and the start proceeds.
			await fs.writeFile(
				sessionLockPath(repo),
				JSON.stringify({ pid: 999999999, startedAt: "2020-01-01T00:00:00.000Z" }) + "\n",
				"utf-8",
			)
			const ok = await postJson(base, "/api/session/start", { task: "x" })
			assert.equal(ok.status, 200)
			spawnedPid = (ok.body as { pid: number }).pid
			// The critical-section lock is released after the response path.
			let lockGone = false
			try {
				await fs.access(sessionLockPath(repo))
			} catch {
				lockGone = true
			}
			assert.ok(lockGone, "start lock must be released after launch")
		} finally {
			server.close()
		}
	} finally {
		if (spawnedPid) {
			try {
				process.kill(spawnedPid, "SIGKILL")
			} catch {
				// already gone
			}
		}
		await fs.rm(fake.dir, { recursive: true, force: true })
		await fs.rm(repo, { recursive: true, force: true })
	}
}

async function testStartSkipsLockWhenOptedOut(): Promise<void> {
	const repo = await tmpRepo()
	const fake = await makeFakeCli()
	const prev = process.env[SESSION_LOCK_DISABLE_ENV]
	let spawnedPid = 0
	try {
		process.env[SESSION_LOCK_DISABLE_ENV] = "1"
		const server = await startDashboardServer({ port: 0, repo, cli: `node ${fake.script}`, repoRoot: fake.dir })
		const addr = server.address()
		const port = typeof addr === "object" && addr ? addr.port : 0
		const base = `http://127.0.0.1:${port}`
		try {
			// Even with a live holder on disk, the opt-out skips the lock.
			await fs.mkdir(path.dirname(sessionLockPath(repo)), { recursive: true })
			await fs.writeFile(
				sessionLockPath(repo),
				JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + "\n",
				"utf-8",
			)
			const ok = await postJson(base, "/api/session/start", { task: "x" })
			assert.equal(ok.status, 200)
			spawnedPid = (ok.body as { pid: number }).pid
		} finally {
			server.close()
		}
	} finally {
		if (prev === undefined) {
			delete process.env[SESSION_LOCK_DISABLE_ENV]
		} else {
			process.env[SESSION_LOCK_DISABLE_ENV] = prev
		}
		if (spawnedPid) {
			try {
				process.kill(spawnedPid, "SIGKILL")
			} catch {
				// already gone
			}
		}
		await fs.rm(fake.dir, { recursive: true, force: true })
		await fs.rm(repo, { recursive: true, force: true })
	}
}

// ─── ensureWorktree session scoping (issue #188) ────────────────────────────

async function initGitRepo(): Promise<string> {
	const repo = await tmpRepo("hc-wt-src-")
	execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" })
	execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"])
	execFileSync("git", ["-C", repo, "config", "user.name", "Test"])
	await fs.writeFile(path.join(repo, "README.md"), "hello\n", "utf-8")
	execFileSync("git", ["-C", repo, "add", "."])
	execFileSync("git", ["-C", repo, "commit", "-m", "init", "--quiet"])
	return repo
}

async function testEnsureWorktreeSessionScope(): Promise<void> {
	const repo = await initGitRepo()
	const wtRoot = await tmpRepo("hc-wt-root-")
	const created: string[] = []
	try {
		// Omitted sessionId = today's shared default, stable across calls.
		const shared1 = ensureWorktree(wtRoot, repo)
		created.push(shared1)
		const shared2 = ensureWorktree(wtRoot, repo)
		assert.equal(shared2, shared1, "shared default must be reused")
		assert.ok((await fs.stat(path.join(shared1, ".git"))).isFile(), "worktree .git must be a gitdir pointer")
		// A sessionId scopes path + branch alongside the shared default.
		const scoped = ensureWorktree(wtRoot, repo, "session-abc-123")
		created.push(scoped)
		assert.notEqual(scoped, shared1, "scoped worktree must differ from the shared default")
		assert.ok(scoped.includes("session-abc-123"), `scoped path must carry the session id, got ${scoped}`)
		assert.ok((await fs.stat(path.join(scoped, ".git"))).isFile())
		assert.equal(ensureWorktree(wtRoot, repo, "session-abc-123"), scoped, "same session reuses its worktree")
		// The shared default is untouched by scoped creation.
		assert.equal(ensureWorktree(wtRoot, repo), shared1)
	} finally {
		for (const wt of created) {
			try {
				execFileSync("git", ["-C", repo, "worktree", "remove", "--force", wt], { stdio: "ignore" })
			} catch {
				// fall through to rm
			}
		}
		await fs.rm(wtRoot, { recursive: true, force: true })
		await fs.rm(repo, { recursive: true, force: true })
	}
}

// ─── Runner ──────────────────────────────────────────────────────────────────

const tests: Array<[string, () => Promise<void>]> = [
	["session-launch: validateSessionStartBody rejects malformed bodies", testValidateBodyRejectsMalformed],
	["session-launch: launchSession spawns a detached process (returns before it finishes)", testStartSpawnsDetachedProcess],
	["session-launch: POST /api/session/start validates + returns sessionId", testStartHttpEndpointValidatesAndSpawns],
	["session-launch: POST /api/session/:id/answer round-trips and unblocks a real escalation", testAnswerRoundTripUnblocksRealEscalation],
	["session-launch: POST /api/session/:id/answer validates + rejects unknown sessions", testAnswerValidatesAndRejectsUnknown],
	["session-launch: GET /api/modes returns the merged mode list", testModesEndpointReturnsMergedModes],
	["session-launch: GET /api/modes requires repo (param or --repo)", testModesEndpointRequiresRepo],
	["session-launch: optional bearer token gates control-plane POSTs, off by default", testTokenGatesControlPlanePosts],
	["session-launch: idempotency map round-trips + replays same-payload, conflicts on different (#191)", testIdempotencyMapRoundTripAndReplay],
	["session-launch: idempotency map is bounded and tolerates corruption (#191)", testIdempotencyMapIsBoundedAndTolerant],
	["session-launch: session lock acquire/release is exclusive to the holder (#189)", testSessionLockAcquireRelease],
	["session-launch: session lock reclaims stale/garbage, never removes a foreign hold (#189)", testSessionLockStaleReclaimAndForeignHold],
	["session-launch: session lock honors the read-only opt-out env (#189)", testSessionLockOptOut],
	["session-launch: POST /api/session/start replays same key+payload, 409s on conflict (#191)", testStartIdempotencyReplaysWithoutSpawn],
	["session-launch: POST /api/session/start 409s while the lock is held, reclaims stale (#189)", testStartRefusesWhileLockHeld],
	["session-launch: POST /api/session/start skips the lock under opt-out (#189)", testStartSkipsLockWhenOptedOut],
	["session-launch: ensureWorktree scopes per-session worktrees alongside the shared default (#188)", testEnsureWorktreeSessionScope],
]

runMain("session-launch", tests)
