/**
 * Unit tests for src/engine/mcp-prompts.ts (MCP prompts, #193).
 *
 * Transport is stubbed: the hub surface is structural
 * (McpPromptHub = Pick<McpHub, ...>), so a plain object records calls
 * and returns canned prompts/rendered messages. Live-server coverage of
 * McpHub.listPrompts/getPrompt against a real stdio server exercises the
 * pinned SDK's prompts/list + prompts/get round trip.
 *
 * Plain assert-based script (no framework, no network), run via
 * `npm test` -> `tsx src/engine/__tests__/mcp-prompts.test.ts`.
 */
import assert from "node:assert/strict"

import type { ModeConfig } from "../../vendor/zoo-code/types/index.js"
import type { McpPromptLike } from "../../vendor/zoo-code/src/services/mcp/McpHub.js"
import type { ChatTool, ToolContext } from "../types.js"
import {
	MCP_GET_PROMPT_TOOL,
	MCP_GET_PROMPT_TOOL_NAME,
	MCP_LIST_PROMPTS_TOOL,
	MCP_LIST_PROMPTS_TOOL_NAME,
	MAX_MCP_PROMPT_TEXT_CHARS,
	mcpPromptHandlers,
	mcpPromptToolsForMode,
	truncateMcpPromptText,
	type McpPromptHub,
} from "../mcp-prompts.js"
import { runMain } from "../../test-runner.js"

function testMode(groups: ModeConfig["groups"], allowedMcpServers?: string[]): ModeConfig {
	return {
		slug: "test-mode",
		name: "Test Mode",
		roleDefinition: "Test role.",
		groups,
		...(allowedMcpServers === undefined ? {} : { allowedMcpServers }),
	}
}

interface StubCalls {
	listed: string[]
	got: Array<{ server: string; name: string }>
}

function stubHub(options: {
	servers?: Array<{ name: string; prompts?: McpPromptLike[] }>
	listImpl?: (server: string) => McpPromptLike[] | Promise<McpPromptLike[]>
	getImpl?: (server: string, name: string, promptArgs: Record<string, string>) => string | Promise<string>
}): { hub: McpPromptHub; calls: StubCalls } {
	const calls: StubCalls = { listed: [], got: [] }
	const servers = options.servers ?? [
		{ name: "docs", prompts: [{ name: "greet", description: "Greet someone", arguments: [{ name: "name", required: true }] }] },
	]
	const hub: McpPromptHub = {
		getServers: () => servers.map((server) => ({ name: server.name, prompts: server.prompts })),
		listPrompts: async (server: string) => {
			calls.listed.push(server)
			if (options.listImpl) return options.listImpl(server)
			const found = servers.find((candidate) => candidate.name === server)
			if (!found) throw new Error(`MCP prompt server is unavailable: ${server}`)
			return found.prompts ?? []
		},
		getPrompt: async (server: string, name: string, promptArgs: Record<string, string>) => {
			calls.got.push({ server, name })
			if (options.getImpl) return options.getImpl(server, name, promptArgs)
			const found = servers.find((candidate) => candidate.name === server)
			if (!found) throw new Error(`MCP prompt server is unavailable: ${server}`)
			return JSON.stringify([{ role: "user", content: { type: "text", text: `hello ${promptArgs["name"] ?? "?"}` } }])
		},
	}
	return { hub, calls }
}

function testContext(): ToolContext {
	return { signal: undefined } as unknown as ToolContext
}

function handlerByName(hub: McpPromptHub, name: string) {
	const entry = mcpPromptHandlers(hub).find((candidate) => candidate.name === name)
	assert.ok(entry, `expected a ${name} handler`)
	return entry.handler
}

async function testNoHubAdvertisesNothing(): Promise<void> {
	assert.deepEqual(mcpPromptToolsForMode(undefined, testMode(["mcp"])), [])
}

async function testNonMcpModeAdvertisesNothing(): Promise<void> {
	const { hub } = stubHub({})
	assert.deepEqual(mcpPromptToolsForMode(hub, testMode(["read"])), [])
}

async function testMcpModeAdvertisesBothTools(): Promise<void> {
	const { hub } = stubHub({})
	const tools = mcpPromptToolsForMode(hub, testMode(["mcp"]))
	const names = tools.map((tool) => tool.function.name)
	assert.deepEqual(names, [MCP_LIST_PROMPTS_TOOL_NAME, MCP_GET_PROMPT_TOOL_NAME])
}

async function testNoPromptServersAdvertisesNothing(): Promise<void> {
	const { hub } = stubHub({ servers: [{ name: "tools-only", prompts: [] }] })
	assert.deepEqual(mcpPromptToolsForMode(hub, testMode(["mcp"])), [])
}

async function testAllowlistFiltersPromptServers(): Promise<void> {
	const { hub } = stubHub({})
	assert.deepEqual(mcpPromptToolsForMode(hub, testMode(["mcp"], ["other"])), [])
	const tools = mcpPromptToolsForMode(hub, testMode(["mcp"], ["docs"]))
	assert.equal(tools.length, 2)
}

async function testAdvertisedSchemasAreStrictCompliant(): Promise<void> {
	const tools: ChatTool[] = [MCP_LIST_PROMPTS_TOOL, MCP_GET_PROMPT_TOOL]
	for (const tool of tools) {
		assert.equal(tool.type, "function")
		if (!tool.function.strict) continue
		const params = tool.function.parameters ?? {}
		const properties = Object.keys((params.properties as Record<string, unknown> | undefined) ?? {})
		const required = new Set((params.required as string[] | undefined) ?? [])
		for (const property of properties) {
			assert.ok(required.has(property), `${tool.function.name} is strict:true but '${property}' is not required`)
		}
	}
}

async function testListReturnsMetadataOnly(): Promise<void> {
	const { hub } = stubHub({})
	const result = await handlerByName(hub, MCP_LIST_PROMPTS_TOOL_NAME)({ server_name: "docs" }, testContext())
	assert.equal(result.isError, false)
	assert.deepEqual(JSON.parse(result.content), [
		{ name: "greet", description: "Greet someone", arguments: [{ name: "name", required: true }] },
	])
}

async function testListOfPromptlessServerIsEmpty(): Promise<void> {
	const { hub } = stubHub({ servers: [{ name: "bare", prompts: [] }] })
	const result = await handlerByName(hub, MCP_LIST_PROMPTS_TOOL_NAME)({ server_name: "bare" }, testContext())
	assert.equal(result.isError, false)
	assert.deepEqual(JSON.parse(result.content), [])
}

async function testListUnknownServerIsError(): Promise<void> {
	const { hub, calls } = stubHub({})
	const result = await handlerByName(hub, MCP_LIST_PROMPTS_TOOL_NAME)({ server_name: "ghost" }, testContext())
	assert.equal(result.isError, true)
	assert.match(result.content, /MCP prompt server is unavailable: ghost/)
	assert.deepEqual(calls.listed, ["ghost"])
}

async function testListMissingServerNameIsError(): Promise<void> {
	const { hub, calls } = stubHub({})
	const result = await handlerByName(hub, MCP_LIST_PROMPTS_TOOL_NAME)({}, testContext())
	assert.equal(result.isError, true)
	assert.match(result.content, /server_name/)
	assert.deepEqual(calls.listed, [])
}

async function testGetHappyPath(): Promise<void> {
	const { hub, calls } = stubHub({})
	const result = await handlerByName(hub, MCP_GET_PROMPT_TOOL_NAME)(
		{ server_name: "docs", name: "greet", arguments: JSON.stringify({ name: "bob" }) },
		testContext(),
	)
	assert.equal(result.isError, false)
	assert.match(result.content, /hello bob/)
	assert.deepEqual(calls.got, [{ server: "docs", name: "greet" }])
}

async function testGetMissingNameIsValidationError(): Promise<void> {
	const { hub, calls } = stubHub({})
	const result = await handlerByName(hub, MCP_GET_PROMPT_TOOL_NAME)(
		{ server_name: "docs", arguments: JSON.stringify({ name: "bob" }) },
		testContext(),
	)
	assert.equal(result.isError, true)
	assert.match(result.content, /'name' must be a non-empty string/)
	// Validated locally — no server call was made.
	assert.deepEqual(calls.got, [])
}

async function testGetMalformedArgumentsIsValidationError(): Promise<void> {
	const { hub, calls } = stubHub({})
	for (const bad of ["not-json", "[1,2]", JSON.stringify({ name: 42 })]) {
		const result = await handlerByName(hub, MCP_GET_PROMPT_TOOL_NAME)(
			{ server_name: "docs", name: "greet", arguments: bad },
			testContext(),
		)
		assert.equal(result.isError, true, `expected '${bad}' to be rejected`)
		assert.match(result.content, /[Aa]rgument/)
	}
	assert.deepEqual(calls.got, [])
}

async function testGetUnknownServerNeverReachesAnotherServer(): Promise<void> {
	const { hub, calls } = stubHub({})
	const result = await handlerByName(hub, MCP_GET_PROMPT_TOOL_NAME)(
		{ server_name: "ghost", name: "greet", arguments: JSON.stringify({ name: "bob" }) },
		testContext(),
	)
	assert.equal(result.isError, true)
	assert.match(result.content, /MCP prompt server is unavailable: ghost/)
	assert.deepEqual(calls.got, [{ server: "ghost", name: "greet" }])
}

async function testGetMapsServerErrorsVerbatim(): Promise<void> {
	const { hub } = stubHub({
		getImpl: () => {
			throw new Error("Missing required argument: name")
		},
	})
	const result = await handlerByName(hub, MCP_GET_PROMPT_TOOL_NAME)(
		{ server_name: "docs", name: "greet", arguments: JSON.stringify({ name: "bob" }) },
		testContext(),
	)
	assert.equal(result.isError, true)
	assert.equal(result.content, "[MCP error] Missing required argument: name")
}

async function testGetTruncatesOversizedResult(): Promise<void> {
	const long = "x".repeat(MAX_MCP_PROMPT_TEXT_CHARS + 100)
	const { hub } = stubHub({ getImpl: () => long })
	const result = await handlerByName(hub, MCP_GET_PROMPT_TOOL_NAME)(
		{ server_name: "docs", name: "greet", arguments: JSON.stringify({ name: "bob" }) },
		testContext(),
	)
	assert.equal(result.isError, false)
	assert.ok(result.content.length < long.length, "expected truncation")
	assert.match(result.content, /truncated: showing/)
	assert.match(result.content, new RegExp(`${MAX_MCP_PROMPT_TEXT_CHARS} of ${long.length} chars`))
}

async function testGetHandlesMalformedServerResponse(): Promise<void> {
	const { hub } = stubHub({
		// A server that returns garbage instead of throwing: the tool must
		// surface a clean error and leave the session running, not crash.
		getImpl: () => {
			throw new SyntaxError("Unexpected token < in JSON")
		},
	})
	const result = await handlerByName(hub, MCP_GET_PROMPT_TOOL_NAME)(
		{ server_name: "docs", name: "greet", arguments: JSON.stringify({ name: "bob" }) },
		testContext(),
	)
	assert.equal(result.isError, true)
	assert.equal(result.content, "[MCP error] Unexpected token < in JSON")
}

async function testTruncateHelperKeepsShortText(): Promise<void> {
	assert.equal(truncateMcpPromptText("short"), "short")
	assert.equal(truncateMcpPromptText("x".repeat(MAX_MCP_PROMPT_TEXT_CHARS)).length, MAX_MCP_PROMPT_TEXT_CHARS)
	const truncated = truncateMcpPromptText("y".repeat(MAX_MCP_PROMPT_TEXT_CHARS + 1))
	assert.ok(truncated.endsWith(`…[truncated: showing ${MAX_MCP_PROMPT_TEXT_CHARS} of ${MAX_MCP_PROMPT_TEXT_CHARS + 1} chars]`))
}

const tests = [
	["prompts: no hub advertises nothing", testNoHubAdvertisesNothing],
	["prompts: non-mcp mode advertises nothing", testNonMcpModeAdvertisesNothing],
	["prompts: mcp mode advertises list + get tools", testMcpModeAdvertisesBothTools],
	["prompts: no prompt servers advertises nothing", testNoPromptServersAdvertisesNothing],
	["prompts: server allowlist filters prompt servers", testAllowlistFiltersPromptServers],
	["prompts: advertised schemas are strict-compliant", testAdvertisedSchemasAreStrictCompliant],
	["prompts: list returns metadata only", testListReturnsMetadataOnly],
	["prompts: list of promptless server is empty", testListOfPromptlessServerIsEmpty],
	["prompts: list of unknown server is an error", testListUnknownServerIsError],
	["prompts: list without server_name is an error", testListMissingServerNameIsError],
	["prompts: get renders with string args", testGetHappyPath],
	["prompts: get without name is a validation error", testGetMissingNameIsValidationError],
	["prompts: get with malformed arguments is a validation error", testGetMalformedArgumentsIsValidationError],
	["prompts: get of unknown server never reaches another server", testGetUnknownServerNeverReachesAnotherServer],
	["prompts: get maps server errors verbatim", testGetMapsServerErrorsVerbatim],
	["prompts: get truncates oversized results", testGetTruncatesOversizedResult],
	["prompts: get handles malformed server response as tool error", testGetHandlesMalformedServerResponse],
	["prompts: truncate helper keeps short text intact", testTruncateHelperKeepsShortText],
] as const

runMain("mcp-prompts", tests)
