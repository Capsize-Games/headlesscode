/**
 * Unit tests for `headlesscode mcp-serve` (src/mcp-server/): the
 * workspace allowlist, arg parsing, and the read-only tool functions
 * against a tiny on-disk fixture. Happy (allowed workspace serves),
 * sad (missing codemap reports how to build one), bad (workspace
 * outside the allowlist roots is refused).
 *
 * Plain assert-based script (no test framework), run via `npm test`.
 */
import assert from "node:assert/strict"
import * as fsp from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"

import { parseMcpServeArgs } from "../cli.js"
import {
	allowedRoots, assertAllowedWorkspace, codemapModuleTool,
	codemapSummaryTool, codesearchLexicalTool, memoryFactsTool,
} from "../tools.js"
import { buildCodemap } from "../../codemap/build.js"
import { LocalMemoryStore } from "../../memory/local.js"
import { runMain } from "../../test-runner.js"

async function mkFixture(): Promise<string> {
	const ws = await fsp.mkdtemp(path.join(os.tmpdir(), "hc-mcp-serve-"))
	await fsp.mkdir(path.join(ws, "src"), { recursive: true })
	await fsp.writeFile(
		path.join(ws, "tsconfig.json"),
		JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "bundler" }, include: ["src"] }),
	)
	await fsp.writeFile(path.join(ws, "src", "index.ts"), "export const needleValue = 1\n")
	await fsp.writeFile(path.join(ws, "src", "user.ts"),
		"import { needleValue } from \"./index.js\"\nexport const y = needleValue\n")
	return ws
}

function testParseArgs(): void {
	assert.deepEqual(parseMcpServeArgs([]), { transport: "stdio", port: 8335 })
	assert.equal(
		parseMcpServeArgs(["--transport", "streamable-http", "--port", "9000"]).port,
		9000,
	)
	assert.throws(() => parseMcpServeArgs(["--transport", "sse"]))
	assert.throws(() => parseMcpServeArgs(["--bogus"]))
}

async function testAllowlist(): Promise<void> {
	const ws = await mkFixture()
	const missing = path.join(os.tmpdir(), "hc-missing-mcp-root-expected")
	assert.equal(assertAllowedWorkspace(ws, [os.tmpdir()]), await fsp.realpath(ws))
	assert.throws(() => assertAllowedWorkspace(ws, ["/nonexistent-root"]))
	const missingRoots = allowedRoots({ HEADLESSCODE_MCP_ROOTS: missing })
	assert.deepEqual(missingRoots, [missing])
	assert.throws(() => assertAllowedWorkspace(ws, missingRoots))
	assert.ok(allowedRoots({}).length >= 1)
}

async function testToolsHappySad(): Promise<void> {
	const ws = await mkFixture()
	assert.match(codemapSummaryTool(ws), /No codemap found/)
	await buildCodemap({ workspaceRoot: ws })
	const summary = JSON.parse(codemapSummaryTool(ws)) as { moduleCount: number }
	assert.ok(summary.moduleCount >= 2)
	const detail = JSON.parse(codemapModuleTool(ws, "src/user.ts")) as {
		imports: unknown[]
	}
	assert.ok(detail.imports.length >= 1)
	assert.match(codemapModuleTool(ws, "src/nope.ts"), /not in codemap/)
	const hits = await codesearchLexicalTool(ws, "needleValue")
	assert.match(hits, /needleValue/)
}

async function testMemoryReadOnly(): Promise<void> {
	const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "hc-mcp-memory-"))
	const store = new LocalMemoryStore({ dir })
	await store.addFact("proj", {
		kind: "decision", content: "use the shared daemon", source: "test",
	})
	const facts = JSON.parse(await memoryFactsTool("proj", dir)) as unknown[]
	assert.equal(facts.length, 1)
}

const tests: Array<[string, () => void | Promise<void>]> = [
	["parse args", testParseArgs],
	["allowlist", testAllowlist],
	["tools happy/sad", testToolsHappySad],
	["memory read-only", testMemoryReadOnly],
]

runMain("mcp-server/tools", tests)
