/**
 * Security regression tests for T6-01, T6-02, and T6-08.
 */
import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import * as http from "node:http"
import * as os from "node:os"
import * as path from "node:path"

import { createCheckpointService } from "../../checkpoints/service.js"
import { eventsFilePath, isSafeSessionId } from "../../engine/events.js"
import { isDashboardArtifactAvailable, renderPage } from "../page.js"
import { startDashboardServer } from "../server.js"
import { executeTool } from "../tool-exec.js"
import { runMain } from "../../test-runner.js"

const GATED_ROUTES: Array<[string, string]> = [
	["GET", "/api/summary"],
	["GET", "/api/session/s1/events"],
	["GET", "/api/settings/mode-models"],
	["GET", "/api/modes"],
	["POST", "/api/projects/ensure-worktree"],
	["POST", "/api/settings/mode-models"],
	["POST", "/api/tool/execute"],
]

function portOf(server: http.Server): number {
	const addr = server.address()
	return typeof addr === "object" && addr ? addr.port : 0
}

function rawStatus(
	port: number,
	reqPath: string,
	headers: Record<string, string>,
): Promise<number> {
	return new Promise((resolve, reject) => {
		const opts = {
			host: "127.0.0.1", port, path: reqPath, method: "GET", headers,
		}
		const req = http.request(opts, (res) => {
			res.resume()
			res.on("end", () => resolve(res.statusCode ?? 0))
		})
		req.on("error", reject)
		req.end()
	})
}

async function assertAuthRequired(
	base: string,
	method: string,
	urlPath: string,
): Promise<void> {
	const unauth = await fetch(base + urlPath, { method })
	assert.equal(unauth.status, 401, `${method} ${urlPath} must 401`)
	const bad = await fetch(base + urlPath, {
		method,
		headers: { authorization: "Bearer wrong" },
	})
	assert.equal(bad.status, 401, `${method} ${urlPath} bad token`)
}

async function testDefaultDenyBearerAuth(): Promise<void> {
	const repo = await fs.mkdtemp(path.join(os.tmpdir(), "hc-sec-auth-"))
	const server = await startDashboardServer({ port: 0, repo, token: "tok1" })
	const base = `http://127.0.0.1:${portOf(server)}`
	try {
		for (const [m, p] of GATED_ROUTES) await assertAuthRequired(base, m, p)
		const ok = await fetch(base + "/api/summary", {
			headers: { authorization: "Bearer tok1" },
		})
		assert.equal(ok.status, 200)
	} finally {
		server.close()
		await fs.rm(repo, { recursive: true, force: true })
	}
}

async function testHostEnforcement(): Promise<void> {
	const repo = await fs.mkdtemp(path.join(os.tmpdir(), "hc-sec-host-"))
	const server = await startDashboardServer({ port: 0, repo })
	const port = portOf(server)
	try {
		const status = await rawStatus(port, "/api/summary", {
			host: `evil.example:${port}`,
		})
		assert.equal(status, 403)
	} finally {
		server.close()
		await fs.rm(repo, { recursive: true, force: true })
	}
}

async function testOriginEnforcement(): Promise<void> {
	const repo = await fs.mkdtemp(path.join(os.tmpdir(), "hc-sec-orig-"))
	const server = await startDashboardServer({ port: 0, repo })
	const base = `http://127.0.0.1:${portOf(server)}`
	try {
		const res = await fetch(base + "/api/session/start", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: "https://evil.example",
			},
			body: JSON.stringify({ task: "hi" }),
		})
		assert.equal(res.status, 403)
	} finally {
		server.close()
		await fs.rm(repo, { recursive: true, force: true })
	}
}

async function postToolExec(
	base: string,
	ct: string,
	ws: string,
): Promise<number> {
	const res = await fetch(base + "/api/tool/execute", {
		method: "POST",
		headers: { "content-type": ct },
		body: JSON.stringify({ workspace: ws, name: "list_files", args: {} }),
	})
	return res.status
}

async function testContentTypeAndWorkspaceScope(): Promise<void> {
	const repo = await fs.mkdtemp(path.join(os.tmpdir(), "hc-sec-ws1-"))
	const out = await fs.mkdtemp(path.join(os.tmpdir(), "hc-sec-ws2-"))
	const server = await startDashboardServer({ port: 0, repo })
	const base = `http://127.0.0.1:${portOf(server)}`
	try {
		assert.equal(await postToolExec(base, "text/plain", out), 403)
		assert.equal(await postToolExec(base, "application/json", out), 403)
		const scoped = await executeTool(
			{ workspace: out, name: "list_files", args: { path: "." } },
			{ allowedRoots: [repo] },
		)
		assert.equal(scoped.isError, true)
	} finally {
		server.close()
		await fs.rm(repo, { recursive: true, force: true })
		await fs.rm(out, { recursive: true, force: true })
	}
}

async function testSessionIdUnitGuards(): Promise<void> {
	assert.equal(isSafeSessionId("valid-1.2_3"), true)
	assert.equal(isSafeSessionId("."), false)
	assert.equal(isSafeSessionId(".."), false)
	assert.equal(isSafeSessionId("../../etc"), false)
	const repo = await fs.mkdtemp(path.join(os.tmpdir(), "hc-sec-u1-"))
	const ckpt = await fs.mkdtemp(path.join(os.tmpdir(), "hc-sec-u2-"))
	try {
		assert.throws(() => eventsFilePath(repo, "../../etc"))
		assert.throws(() =>
			createCheckpointService({
				taskId: "../../etc", workspaceRoot: repo, checkpointDir: ckpt,
			}),
		)
	} finally {
		await fs.rm(repo, { recursive: true, force: true })
		await fs.rm(ckpt, { recursive: true, force: true })
	}
}

async function testSessionIdHttpGuards(): Promise<void> {
	const repo = await fs.mkdtemp(path.join(os.tmpdir(), "hc-sec-h1-"))
	const ckpt = await fs.mkdtemp(path.join(os.tmpdir(), "hc-sec-h2-"))
	const srv = await startDashboardServer({ port: 0, repo, checkpointDir: ckpt })
	const base = `http://127.0.0.1:${portOf(srv)}`
	const hdrs = { "content-type": "application/json" }
	try {
		const r1 = await fetch(base + "/api/session/..%2F..%2Ftarget/events")
		const r2 = await fetch(base + "/api/checkpoints?session=../../etc")
		const u3 = base + "/api/checkpoints/restore?session=.."
		const r3 = await fetch(u3, { method: "POST", headers: hdrs, body: "{}" })
		assert.deepEqual([r1.status, r2.status, r3.status], [400, 400, 400])
	} finally {
		srv.close()
		await fs.rm(repo, { recursive: true, force: true })
		await fs.rm(ckpt, { recursive: true, force: true })
	}
}

async function writeFakeUiArtifact(uiDir: string): Promise<void> {
	await fs.mkdir(path.join(uiDir, "assets"), { recursive: true })
	const tpl = '<div data-r="__CAPSIZE_REPO_BOOTSTRAP__"></div>' +
		'<link rel="stylesheet" href="assets/headlesscode.css">' +
		'<script src="assets/headlesscode.js"></script>'
	await fs.writeFile(path.join(uiDir, "page-template.html"), tpl)
	await fs.writeFile(path.join(uiDir, "assets", "headlesscode.css"), "body{}")
	await fs.writeFile(path.join(uiDir, "assets", "headlesscode.js"), "1+1")
}

async function testPageUiDirConfig(): Promise<void> {
	const uiDir = await fs.mkdtemp(path.join(os.tmpdir(), "hc-sec-ui-"))
	const prev = process.env.HEADLESSCODE_DASHBOARD_UI_DIR
	try {
		await writeFakeUiArtifact(uiDir)
		process.env.HEADLESSCODE_DASHBOARD_UI_DIR = uiDir
		assert.equal(isDashboardArtifactAvailable(), true)
		const html = renderPage('x" onclick="alert(1)')
		assert.ok(html.includes("&quot;"))
		assert.ok(!html.includes("/home/joe/Projects"))
	} finally {
		if (prev === undefined) delete process.env.HEADLESSCODE_DASHBOARD_UI_DIR
		else process.env.HEADLESSCODE_DASHBOARD_UI_DIR = prev
		await fs.rm(uiDir, { recursive: true, force: true })
	}
}

const tests: Array<[string, () => Promise<void>]> = [
	["T6-01: default-deny bearer auth", testDefaultDenyBearerAuth],
	["T6-01: loopback Host check", testHostEnforcement],
	["T6-01: loopback Origin check", testOriginEnforcement],
	["T6-01: Content-Type and workspace", testContentTypeAndWorkspaceScope],
	["T6-02: sessionId unit traversal guards", testSessionIdUnitGuards],
	["T6-02: sessionId HTTP traversal guards", testSessionIdHttpGuards],
	["T6-08: dashboard UI dir env fallback", testPageUiDirConfig],
]

runMain("audit-security", tests)
