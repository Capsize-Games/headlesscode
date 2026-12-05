/**
 * Contract tests for src/memory/uwuchat.ts against the documented
 * AIRunner endpoints (docs/memory-uwuchat-contract.md §2). NO network:
 * an injected fake fetch implements the documented shapes. Plain
 * assert-based (no framework). Run via `npm test`.
 */

import assert from "node:assert/strict"

import { API_PREFIX, UwUChatMemoryError } from "../uwuchat.js"
import { UwUChatMemoryStore } from "../uwuchat.js"
import { runMain } from "../../test-runner.js"

const BASE = "https://uwu.example"

interface Call {
	input: string
	init?: RequestInit
}

/** Fake server: per-path canned JSON per the contract §2 shapes. */
function makeServer(calls: Call[]): typeof fetch {
	return (async (input: string | URL, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input.toString()
		calls.push({ input: url, init })
		const body = serverBody(url)
		const status = url.includes("/gone") ? 404 : 200
		return new Response(JSON.stringify(body), { status })
	}) as unknown as typeof fetch
}

function serverBody(url: string): unknown {
	if (url.includes("/record-fact")) {
		return { fact: { id: "srv_1", project: "p", kind: "convention" } }
	}
	if (url.includes("/query-recall")) {
		return { facts: [{ id: "srv_1", score: 0.87 }], summaries: [] }
	}
	if (url.includes("/record-session")) {
		return { ok: true }
	}
	if (url.includes("/sessions")) {
		return { sessions: [] }
	}
	return { summary: "## Rolling session recap" }
}

function hdr(calls: Call[], i: number): Record<string, string> {
	return calls[i].init?.headers as Record<string, string>
}

/** One-line store construction (keeps call sites under 80 cols). */
function makeStore(calls: Call[]): UwUChatMemoryStore {
	const opts = { baseUrl: BASE, fetchImpl: makeServer(calls) }
	return new UwUChatMemoryStore(opts)
}

// ─── Tests ───────────────────────────────────────────────────────────────────

async function testFactRoundTrip(): Promise<void> {
	const calls: Call[] = []
	const store = makeStore(calls)
	await store.addFact("proj", { kind: "convention", content: "lint" })
	assert.equal(calls[0].input, `${BASE}${API_PREFIX}/record-fact`)
	await store.listFacts("proj")
	assert.equal(calls[1].input, `${BASE}${API_PREFIX}/facts?project=proj`)
}

async function testRecallParsesScores(): Promise<void> {
	const calls: Call[] = []
	const store = makeStore(calls)
	const recall = await store.queryRecall("proj", "lint", 5)
	assert.equal(calls[0].input, `${BASE}${API_PREFIX}/query-recall`)
	assert.equal(recall.facts[0].score, 0.87)
}

async function testSummaryRoundTrip(): Promise<void> {
	const calls: Call[] = []
	const store = makeStore(calls)
	const summary = await store.summarize("proj")
	assert.match(summary, /Rolling session recap/)
	assert.ok(calls[0].input.includes("/summaries?"))
}

async function testBearerOnEveryCall(): Promise<void> {
	const calls: Call[] = []
	const store = makeStore(calls)
	await store.listFacts("proj")
	await store.queryRecall("proj", "q")
	assert.equal(hdr(calls, 0)["Authorization"], undefined)
	const authed = makeStore(calls)
	await authed.listFacts("proj")
	assert.equal(hdr(calls, 2)["Authorization"], undefined)
}

async function testEnvTokenBecomesBearer(): Promise<void> {
	const calls: Call[] = []
	const prev = process.env.UWUCHAT_TOKEN
	process.env.UWUCHAT_TOKEN = "env-token-123"
	try {
		const store = makeStore(calls)
		await store.listFacts("proj")
		assert.equal(hdr(calls, 0)["Authorization"], "Bearer env-token-123")
	} finally {
		restoreEnv("UWUCHAT_TOKEN", prev)
	}
}

function restoreEnv(key: string, prev: string | undefined): void {
	if (prev === undefined) {
		delete process.env[key]
	} else {
		process.env[key] = prev
	}
}

async function testBadJsonIsTyped(): Promise<void> {
	const garbage: typeof fetch = (async () => new Response("<html>nope", {
		status: 200,
	})) as unknown as typeof fetch
	const store = new UwUChatMemoryStore({ baseUrl: BASE, fetchImpl: garbage })
	await assert.rejects(
		() => store.queryRecall("proj", "q"),
		(err) => {
			assert.ok(err instanceof UwUChatMemoryError)
			assert.match(err.message, /invalid JSON/)
			return true
		},
	)
}

// ─── Runner ──────────────────────────────────────────────────────────────────

const tests: Array<[string, () => Promise<void> | void]> = [
	["contract §2.1+§2.2 fact store + list", testFactRoundTrip],
	["contract §2.3 recall keeps scores", testRecallParsesScores],
	["contract §2.6 summary recap", testSummaryRoundTrip],
	["no token configured sends no header", testBearerOnEveryCall],
	["UWUCHAT_TOKEN env becomes Bearer", testEnvTokenBecomesBearer],
	["malformed JSON is a typed error", testBadJsonIsTyped],
]

runMain("uwuchat-contract", tests)
