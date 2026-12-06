/**
 * Unit tests for src/engine/mcp-prompts.ts (MCP prompts, #193).
 */
import assert from "node:assert/strict"

import type {
	McpPromptLike,
} from "../../vendor/zoo-code/src/services/mcp/McpHub.js"
import type { ToolHandler } from "../types.js"
import {
	MCP_GET_PROMPT_TOOL, MCP_GET_PROMPT_TOOL_NAME,
	MCP_LIST_PROMPTS_TOOL, MCP_LIST_PROMPTS_TOOL_NAME,
	MAX_MCP_PROMPT_TEXT_CHARS, mcpPromptHandlers, mcpPromptToolsForMode,
	truncateMcpPromptText, type McpPromptHub,
} from "../mcp-prompts.js"
import {
	assertStrictChatTools, findMcpHandler, mcpTestContext, mcpTestMode,
} from "./mcp-test-helpers.js"
import { runMain } from "../../test-runner.js"

interface PromptCalls {
	listed: string[]
	got: Array<{ server: string; name: string }>
}

interface PromptStubOpts {
	servers?: Array<{ name: string; prompts?: McpPromptLike[] }>
	listImpl?: (server: string) => McpPromptLike[] | Promise<McpPromptLike[]>
	getImpl?: (
		server: string,
		name: string,
		args: Record<string, string>,
	) => string | Promise<string>
}

const DEFAULT_SERVERS: Array<{ name: string; prompts?: McpPromptLike[] }> = [
	{
		name: "docs",
		prompts: [
			{
				name: "greet",
				description: "Greet someone",
				arguments: [{ name: "name", required: true }],
			},
		],
	},
]

function defaultPromptReply(
	servers: Array<{ name: string; prompts?: McpPromptLike[] }>,
	server: string,
	args: Record<string, string>,
): string {
	if (!servers.some((c) => c.name === server)) {
		throw new Error(`MCP prompt server is unavailable: ${server}`)
	}
	const text = `hello ${args["name"] ?? "?"}`
	return JSON.stringify([{ role: "user", content: { type: "text", text } }])
}

function defaultListPrompts(
	servers: Array<{ name: string; prompts?: McpPromptLike[] }>,
	server: string,
): McpPromptLike[] {
	const hit = servers.find((c) => c.name === server)
	if (!hit) throw new Error(`MCP prompt server is unavailable: ${server}`)
	return hit.prompts ?? []
}

type PromptStub = { hub: McpPromptHub; calls: PromptCalls }

function promptStub(opts: PromptStubOpts = {}): PromptStub {
	const calls: PromptCalls = { listed: [], got: [] }
	const servers = opts.servers ?? DEFAULT_SERVERS
	const hub: McpPromptHub = {
		getServers: () => servers.map((s) => ({ name: s.name, prompts: s.prompts })),
		listPrompts: async (server: string) => {
			calls.listed.push(server)
			return opts.listImpl
				? opts.listImpl(server)
				: defaultListPrompts(servers, server)
		},
		getPrompt: async (server, name, args) => {
			calls.got.push({ server, name })
			return opts.getImpl
				? opts.getImpl(server, name, args)
				: defaultPromptReply(servers, server, args)
		},
	}
	return { hub, calls }
}

function pickHandler(hub: McpPromptHub, name: string): ToolHandler {
	return findMcpHandler(mcpPromptHandlers(hub), name)
}

async function testExposure(): Promise<void> {
	assert.deepEqual(mcpPromptToolsForMode(undefined, mcpTestMode(["mcp"])), [])
	const { hub } = promptStub()
	assert.deepEqual(mcpPromptToolsForMode(hub, mcpTestMode(["read"])), [])
	const tools = mcpPromptToolsForMode(hub, mcpTestMode(["mcp"]))
	assert.deepEqual(tools.map((t) => t.function.name), [
		MCP_LIST_PROMPTS_TOOL_NAME,
		MCP_GET_PROMPT_TOOL_NAME,
	])
	const bare = promptStub({ servers: [{ name: "bare", prompts: [] }] })
	assert.deepEqual(mcpPromptToolsForMode(bare.hub, mcpTestMode(["mcp"])), [])
	assert.deepEqual(
		mcpPromptToolsForMode(hub, mcpTestMode(["mcp"], ["other"])),
		[],
	)
	assert.equal(
		mcpPromptToolsForMode(hub, mcpTestMode(["mcp"], ["docs"])).length,
		2,
	)
}

async function testSchemasAreStrict(): Promise<void> {
	assertStrictChatTools([MCP_LIST_PROMPTS_TOOL, MCP_GET_PROMPT_TOOL])
}

async function testListPrompts(): Promise<void> {
	const { hub } = promptStub()
	const list = pickHandler(hub, MCP_LIST_PROMPTS_TOOL_NAME)
	const ok = await list({ server_name: "docs" }, mcpTestContext())
	assert.equal(ok.isError, false)
	assert.deepEqual(JSON.parse(ok.content), DEFAULT_SERVERS[0].prompts)
	const bare = promptStub({ servers: [{ name: "bare", prompts: [] }] })
	const empty = await pickHandler(bare.hub, MCP_LIST_PROMPTS_TOOL_NAME)(
		{ server_name: "bare" },
		mcpTestContext(),
	)
	assert.equal(empty.isError, false)
	assert.deepEqual(JSON.parse(empty.content), [])
}

async function testListPromptErrors(): Promise<void> {
	const { hub, calls } = promptStub()
	const list = pickHandler(hub, MCP_LIST_PROMPTS_TOOL_NAME)
	const ghost = await list({ server_name: "ghost" }, mcpTestContext())
	assert.equal(ghost.isError, true)
	assert.match(ghost.content, /MCP prompt server is unavailable: ghost/)
	assert.deepEqual(calls.listed, ["ghost"])
	const missing = await list({}, mcpTestContext())
	assert.equal(missing.isError, true)
	assert.match(missing.content, /server_name/)
	assert.deepEqual(calls.listed, ["ghost"])
}

async function testGetPromptHappy(): Promise<void> {
	const { hub, calls } = promptStub()
	const get = pickHandler(hub, MCP_GET_PROMPT_TOOL_NAME)
	const ok = await get(
		{ server_name: "docs", name: "greet", arguments: '{"name":"bob"}' },
		mcpTestContext(),
	)
	assert.equal(ok.isError, false)
	assert.match(ok.content, /hello bob/)
	assert.deepEqual(calls.got, [{ server: "docs", name: "greet" }])
}

async function testGetPromptValidation(): Promise<void> {
	const { hub, calls } = promptStub()
	const get = pickHandler(hub, MCP_GET_PROMPT_TOOL_NAME)
	const noName = await get(
		{ server_name: "docs", arguments: '{"name":"bob"}' },
		mcpTestContext(),
	)
	assert.equal(noName.isError, true)
	assert.match(noName.content, /'name' must be a non-empty string/)
	for (const bad of ["not-json", "[1,2]", '{"name":42}']) {
		const res = await get(
			{ server_name: "docs", name: "greet", arguments: bad },
			mcpTestContext(),
		)
		assert.equal(res.isError, true)
		assert.match(res.content, /[Aa]rgument/)
	}
	assert.deepEqual(calls.got, [])
}

async function testGetPromptServerErrors(): Promise<void> {
	const { hub, calls } = promptStub()
	const args = { server_name: "ghost", name: "greet", arguments: '{"name":"a"}' }
	const ghost = await pickHandler(hub, MCP_GET_PROMPT_TOOL_NAME)(
		args, mcpTestContext(),
	)
	assert.equal(ghost.isError, true)
	assert.match(ghost.content, /MCP prompt server is unavailable: ghost/)
	assert.deepEqual(calls.got, [{ server: "ghost", name: "greet" }])
	const errStub = promptStub({
		getImpl: () => { throw new Error("Missing required argument: name") },
	})
	const errRes = await pickHandler(errStub.hub, MCP_GET_PROMPT_TOOL_NAME)(
		{ ...args, server_name: "docs" }, mcpTestContext(),
	)
	assert.equal(errRes.content, "[MCP error] Missing required argument: name")
}

async function testGetPromptMalformedError(): Promise<void> {
	const syntaxStub = promptStub({
		getImpl: () => {
			throw new SyntaxError("Unexpected token < in JSON")
		},
	})
	const synRes = await pickHandler(syntaxStub.hub, MCP_GET_PROMPT_TOOL_NAME)(
		{ server_name: "docs", name: "greet", arguments: '{"name":"bob"}' },
		mcpTestContext(),
	)
	assert.equal(synRes.isError, true)
	assert.equal(synRes.content, "[MCP error] Unexpected token < in JSON")
}

async function testPromptTruncation(): Promise<void> {
	const long = "x".repeat(MAX_MCP_PROMPT_TEXT_CHARS + 100)
	const { hub } = promptStub({ getImpl: () => long })
	const res = await pickHandler(hub, MCP_GET_PROMPT_TOOL_NAME)(
		{ server_name: "docs", name: "greet", arguments: '{"name":"bob"}' },
		mcpTestContext(),
	)
	assert.equal(res.isError, false)
	assert.ok(res.content.length < long.length)
	assert.match(res.content, /truncated: showing/)
	assert.equal(truncateMcpPromptText("short"), "short")
	const exact = "x".repeat(MAX_MCP_PROMPT_TEXT_CHARS)
	assert.equal(truncateMcpPromptText(exact).length, MAX_MCP_PROMPT_TEXT_CHARS)
	const cut = truncateMcpPromptText("y".repeat(MAX_MCP_PROMPT_TEXT_CHARS + 1))
	assert.match(cut, /truncated: showing/)
}

const tests = [
	["prompts: mode and allowlist exposure", testExposure],
	["prompts: advertised schemas are strict-compliant", testSchemasAreStrict],
	["prompts: list metadata", testListPrompts],
	["prompts: list error cases", testListPromptErrors],
	["prompts: get happy path", testGetPromptHappy],
	["prompts: get validation errors", testGetPromptValidation],
	["prompts: get server errors", testGetPromptServerErrors],
	["prompts: get malformed server error", testGetPromptMalformedError],
	["prompts: truncation bounds", testPromptTruncation],
] as const

runMain("mcp-prompts", tests)
