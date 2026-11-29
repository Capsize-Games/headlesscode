/**
 * Tests for src/dashboard/tool-exec.ts — the synchronous single-tool
 * endpoint (POST /api/tool/execute) used by UwUChat's code-mode agent tools.
 *
 * Covers the pure `executeTool` function (temp workspace, real executor) and
 * the HTTP layer (startDashboardServer + fetch).
 *
 * Plain assert-based script (no test framework, no network), run via
 * `npm test` -> `tsx src/dashboard/__tests__/tool-exec.test.ts`.
 */

import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

import { executeTool } from "../tool-exec.js"
import { startDashboardServer } from "../server.js"
import type { Server } from "node:http"
import { runMain } from "../../test-runner.js"

async function mkTmpWorkspace(prefix: string): Promise<string> {
	return fs.mkdtemp(path.join(os.tmpdir(), prefix))
}

async function startServer(repo: string): Promise<{ server: Server; port: number }> {
	const server = await startDashboardServer({ port: 0, repo })
	const addr = server.address()
	const port = typeof addr === "object" && addr ? addr.port : 0
	return { server, port }
}

async function postJson(
	base: string,
	body: unknown,
): Promise<{ status: number; body: unknown }> {
	const res = await fetch(base + "/api/tool/execute", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	})
	const text = await res.text()
	let parsed: unknown
	try {
		parsed = JSON.parse(text)
	} catch {
		parsed = text
	}
	return { status: res.status, body: parsed }
}

// ─── executeTool: command execution ─────────────────────────────────────────

async function testExecuteCommandRunsAndReturnsOutput(): Promise<void> {
	const ws = await mkTmpWorkspace("hc-tool-exec-ok-")
	try {
		const result = await executeTool({
			workspace: ws,
			name: "execute_command",
			args: { command: "echo hello-from-tool-exec" },
		})
		assert.equal(result.isError, false)
		assert.equal(result.ok, true)
		assert.ok(result.content.includes("hello-from-tool-exec"), `output echoed, got: ${result.content}`)
	} finally {
		await fs.rm(ws, { recursive: true, force: true })
	}
}

async function testDeniedCommandIsRefused(): Promise<void> {
	const ws = await mkTmpWorkspace("hc-tool-exec-deny-")
	const prev = process.env.HEADLESSCODE_DENIED_COMMANDS
	process.env.HEADLESSCODE_DENIED_COMMANDS = "rm "
	try {
		const result = await executeTool({
			workspace: ws,
			name: "execute_command",
			args: { command: "rm -rf ./scratch" },
		})
		assert.equal(result.isError, true, "denied command must be an error")
		assert.match(result.content, /denied by the permissions policy/i)
	} finally {
		if (prev === undefined) {
			delete process.env.HEADLESSCODE_DENIED_COMMANDS
		} else {
			process.env.HEADLESSCODE_DENIED_COMMANDS = prev
		}
		await fs.rm(ws, { recursive: true, force: true })
	}
}

async function testPathEscapingReadIsRefused(): Promise<void> {
	const ws = await mkTmpWorkspace("hc-tool-exec-escape-")
	try {
		const result = await executeTool({
			workspace: ws,
			name: "read_file",
			args: { path: "/etc/passwd" },
		})
		assert.equal(result.isError, true)
		assert.match(result.content, /escape/i)
	} finally {
		await fs.rm(ws, { recursive: true, force: true })
	}
}

/**
 * Regression test for issue #186: `executeTool` must dispose AFTER the
 * execute settles. Before the fix, `executor.dispose()` ran synchronously
 * in a `finally` around the still-pending promise — clearing an empty
 * background set while the child was still spawning — so a timed-out
 * `execute_command` child was orphaned past the call. After the fix the
 * timed-out child is reaped before `executeTool` resolves.
 */
async function testTimedOutChildIsReapedAfterSettle(): Promise<void> {
	const ws = await mkTmpWorkspace("hc-tool-exec-reap-")
	try {
		// `exec -a` gives the sleeper a unique argv[0] so the reap check
		// below can't match unrelated processes.
		const unique = `hc-reap-${process.pid}-${Date.now()}`
		// Prove `ps` works in this environment FIRST — the reap assertion
		// below must be evidence, never a vacuous pass.
		const psProbe = execFileSync("ps", ["-eo", "args"], { encoding: "utf-8" })
		assert.ok(psProbe.length > 0, "ps -eo args must return output in this environment")
		const result = await executeTool({
			workspace: ws,
			name: "execute_command",
			args: { command: `exec -a ${unique} sleep 60`, timeout: 1 },
		})
		assert.match(result.content, /timed out/i)
		const deadline = Date.now() + 5000
		let leftover = ""
		while (Date.now() < deadline) {
			leftover = liveProcessLines(unique)
			if (!leftover) {
				break
			}
			await sleep(100)
		}
		assert.equal(leftover, "", `timed-out child must be reaped, still running: ${leftover}`)
	} finally {
		await fs.rm(ws, { recursive: true, force: true })
	}
}

/** `ps` lines mentioning `marker`, or "" when none (or ps is unavailable). */
function liveProcessLines(marker: string): string {
	let out: string
	try {
		out = execFileSync("ps", ["-eo", "args"], { encoding: "utf-8" })
	} catch {
		return ""
	}
	return out
		.split("\n")
		.filter((line) => line.includes(marker))
		.join("\n")
}

async function testUnknownToolIsError(): Promise<void> {
	const ws = await mkTmpWorkspace("hc-tool-exec-unknown-")
	try {
		const result = await executeTool({
			workspace: ws,
			name: "definitely_not_a_tool",
			args: {},
		})
		assert.equal(result.isError, true)
		assert.match(result.content, /Unknown tool/i)
	} finally {
		await fs.rm(ws, { recursive: true, force: true })
	}
}

async function testInvalidRequestsRejected(): Promise<void> {
	const ws = await mkTmpWorkspace("hc-tool-exec-invalid-")
	try {
		const missingWs = await executeTool({
			workspace: "",
			name: "execute_command",
			args: { command: "echo hi" },
		})
		assert.equal(missingWs.isError, true)
		assert.match(missingWs.content, /workspace/)

		const missingName = await executeTool({
			workspace: ws,
			name: "",
			args: {},
		})
		assert.equal(missingName.isError, true)
		assert.match(missingName.content, /name/)
	} finally {
		await fs.rm(ws, { recursive: true, force: true })
	}
}

// ─── HTTP layer: POST /api/tool/execute ─────────────────────────────────────

async function testHttpEndpointRunsCommand(): Promise<void> {
	const ws = await mkTmpWorkspace("hc-tool-exec-http-")
	const { server, port } = await startServer(ws)
	try {
		const { status, body } = await postJson(`http://127.0.0.1:${port}`, {
			workspace: ws,
			name: "execute_command",
			args: { command: "echo http-ok" },
		})
		assert.equal(status, 200)
		const typed = body as { ok: boolean; isError: boolean; content: string }
		assert.equal(typed.ok, true)
		assert.equal(typed.isError, false)
		assert.ok(typed.content.includes("http-ok"), `output echoed, got: ${typed.content}`)
	} finally {
		server.close()
		await fs.rm(ws, { recursive: true, force: true })
	}
}

async function testHttpEndpointRejectsBadBody(): Promise<void> {
	const ws = await mkTmpWorkspace("hc-tool-exec-http-bad-")
	const { server, port } = await startServer(ws)
	try {
		const { status, body } = await postJson(`http://127.0.0.1:${port}`, {
			workspace: "",
			name: "execute_command",
			args: {},
		})
		assert.equal(status, 200, "validation failures are ToolExecuteResult errors (200)")
		const typed = body as { isError: boolean; content: string }
		assert.equal(typed.isError, true)
		assert.match(typed.content, /workspace/)
	} finally {
		server.close()
		await fs.rm(ws, { recursive: true, force: true })
	}
}

// ─── Runner ─────────────────────────────────────────────────────────────────

const tests: Array<[string, () => Promise<void>]> = [
	["execute_command runs and returns output", testExecuteCommandRunsAndReturnsOutput],
	["timed-out execute_command child is reaped after settle (#186)", testTimedOutChildIsReapedAfterSettle],
	["denied command (HEADLESSCODE_DENIED_COMMANDS) is refused", testDeniedCommandIsRefused],
	["path-escaping read_file is refused", testPathEscapingReadIsRefused],
	["unknown tool returns Unknown tool error", testUnknownToolIsError],
	["invalid requests (missing workspace/name) rejected", testInvalidRequestsRejected],
	["HTTP POST /api/tool/execute runs a command", testHttpEndpointRunsCommand],
	["HTTP POST /api/tool/execute rejects bad body", testHttpEndpointRejectsBadBody],
]

runMain("tool-exec", tests)
