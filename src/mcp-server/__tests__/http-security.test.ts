/**
 * HTTP transport security tests for src/mcp-server/server.ts (T6-03).
 */
import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import * as http from "node:http"
import * as os from "node:os"
import * as path from "node:path"

import { MAX_BODY_BYTES, serveHttp } from "../server.js"
import { runMain } from "../../test-runner.js"

function portOf(server: http.Server): number {
	const addr = server.address()
	return typeof addr === "object" && addr ? addr.port : 0
}

function sendBadHostPost(
	port: number,
	headers: Record<string, string>,
	body: string,
): Promise<number> {
	return new Promise((resolve, reject) => {
		const opts = {
			host: "127.0.0.1", port, path: "/mcp", method: "POST", headers,
		}
		const req = http.request(opts, (res) => {
			res.resume()
			res.on("end", () => resolve(res.statusCode ?? 0))
		})
		req.on("error", reject)
		req.end(body)
	})
}

function initPayload(): string {
	return JSON.stringify({
		jsonrpc: "2.0",
		id: 1,
		method: "initialize",
		params: {
			protocolVersion: "2024-11-05",
			capabilities: {},
			clientInfo: { name: "test", version: "1.0.0" },
		},
	})
}

async function postMcp(
	base: string,
	headers: Record<string, string>,
	body = initPayload(),
): Promise<number> {
	const res = await fetch(base, { method: "POST", headers, body })
	return res.status
}

async function testAuthCheck(): Promise<void> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "hc-mcp-auth-"))
	const server = await serveHttp({ roots: [root], token: "mcp-secret" }, 0)
	const base = `http://127.0.0.1:${portOf(server)}/mcp`
	try {
		assert.equal(await postMcp(base, { "content-type": "application/json" }), 401)
		assert.equal(
			await postMcp(base, {
				"content-type": "application/json",
				authorization: "Bearer no",
			}),
			401,
		)
	} finally {
		server.close()
		await fs.rm(root, { recursive: true, force: true })
	}
}

async function testHostCheck(): Promise<void> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "hc-mcp-host-"))
	const server = await serveHttp({ roots: [root], token: "mcp-secret" }, 0)
	const port = portOf(server)
	const hdrs = {
		host: `evil.example:${port}`,
		"content-type": "application/json",
		authorization: "Bearer mcp-secret",
	}
	try {
		assert.equal(await sendBadHostPost(port, hdrs, initPayload()), 403)
	} finally {
		server.close()
		await fs.rm(root, { recursive: true, force: true })
	}
}

async function testOriginCheck(): Promise<void> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "hc-mcp-orig-"))
	const server = await serveHttp({ roots: [root], token: "mcp-secret" }, 0)
	const base = `http://127.0.0.1:${portOf(server)}/mcp`
	try {
		const status = await postMcp(base, {
			"content-type": "application/json",
			authorization: "Bearer mcp-secret",
			origin: "https://evil.example",
		})
		assert.equal(status, 403)
	} finally {
		server.close()
		await fs.rm(root, { recursive: true, force: true })
	}
}

async function testContentTypeAndBodyLimit(): Promise<void> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "hc-mcp-size-"))
	const server = await serveHttp({ roots: [root], token: "mcp-secret" }, 0)
	const base = `http://127.0.0.1:${portOf(server)}/mcp`
	const auth = "Bearer mcp-secret"
	try {
		assert.equal(
			await postMcp(base, { "content-type": "text/plain", authorization: auth }),
			403,
		)
		const big = JSON.stringify({ pad: "x".repeat(MAX_BODY_BYTES + 32) })
		const hdrs = { "content-type": "application/json", authorization: auth }
		assert.equal(await postMcp(base, hdrs, big), 413)
	} finally {
		server.close()
		await fs.rm(root, { recursive: true, force: true })
	}
}

async function testAuthorizedInitializeSucceeds(): Promise<void> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "hc-mcp-ok-"))
	const server = await serveHttp({ roots: [root], token: "mcp-secret" }, 0)
	const base = `http://127.0.0.1:${portOf(server)}/mcp`
	try {
		const status = await postMcp(base, {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			authorization: "Bearer mcp-secret",
		})
		assert.equal(status, 200)
	} finally {
		server.close()
		await fs.rm(root, { recursive: true, force: true })
	}
}

const tests: Array<[string, () => Promise<void>]> = [
	["T6-03: enforces bearer auth", testAuthCheck],
	["T6-03: enforces loopback Host check", testHostCheck],
	["T6-03: enforces loopback Origin check", testOriginCheck],
	["T6-03: enforces Content-Type and limit", testContentTypeAndBodyLimit],
	["T6-03: authorized MCP init succeeds", testAuthorizedInitializeSucceeds],
]

runMain("mcp-http-security", tests)
