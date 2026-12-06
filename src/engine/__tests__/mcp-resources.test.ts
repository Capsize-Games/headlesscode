/**
 * Unit tests for src/engine/mcp-resources.ts (MCP resources, #192).
 *
 * Transport is stubbed: the hub surface is structural
 * (McpResourceHub = Pick<McpHub, ...>), so a plain object records calls
 * and returns canned resources/text. Live-server coverage of
 * McpHub.listResources/readResource belongs to the integration phase
 * (needs the pinned SDK + a stdio fixture server).
 *
 * Plain assert-based script (no framework, no network), run via
 * `npm test` -> `tsx src/engine/__tests__/mcp-resources.test.ts`.
 */
import assert from "node:assert/strict"

import type { McpResourceLike } from "../../vendor/zoo-code/src/services/mcp/McpHub.js"
import type { ChatTool, ToolContext, ToolHandler } from "../types.js"
import {
	MCP_ACCESS_RESOURCE_TOOL_NAME,
	MCP_LIST_RESOURCES_TOOL_NAME,
	MCP_LIST_RESOURCES_TOOL,
	MAX_MCP_RESOURCE_TEXT_CHARS,
	MAX_MCP_RESOURCE_URI_CHARS,
	mcpResourceHandlers,
	mcpResourceToolsForMode,
	truncateMcpResourceText,
	type McpResourceHub,
} from "../mcp-resources.js"
import {
	assertStrictChatTools,
	findMcpHandler,
	mcpTestContext,
	mcpTestMode,
} from "./mcp-test-helpers.js"
import { runMain } from "../../test-runner.js"

interface StubCalls {
	listed: string[]
	read: Array<{ server: string; uri: string }>
}

function stubHub(options: {
	servers?: Array<{ name: string; resources?: McpResourceLike[] }>
	listImpl?: (server: string) => McpResourceLike[] | Promise<McpResourceLike[]>
	readImpl?: (server: string, uri: string) => string | Promise<string>
}): { hub: McpResourceHub; calls: StubCalls } {
	const calls: StubCalls = { listed: [], read: [] }
	const servers = options.servers ?? [{ name: "files", resources: [{ uri: "file:///notes.md", name: "notes" }] }]
	const hub: McpResourceHub = {
		getServers: () => servers.map((server) => ({ name: server.name, resources: server.resources })),
		listResources: async (server: string) => {
			calls.listed.push(server)
			if (options.listImpl) return options.listImpl(server)
			const found = servers.find((candidate) => candidate.name === server)
			if (!found) throw new Error(`MCP resource server is unavailable: ${server}`)
			return found.resources ?? []
		},
		readResource: async (server: string, uri: string) => {
			calls.read.push({ server, uri })
			if (options.readImpl) return options.readImpl(server, uri)
			const found = servers.find((candidate) => candidate.name === server)
			if (!found) throw new Error(`MCP resource server is unavailable: ${server}`)
			return `content of ${uri}`
		},
	}
	return { hub, calls }
}

function testContext(): ToolContext {
	return mcpTestContext()
}

function handlerByName(hub: McpResourceHub, name: string): ToolHandler {
	return findMcpHandler(mcpResourceHandlers(hub), name)
}

async function testNoHubAdvertisesNothing(): Promise<void> {
	assert.deepEqual(mcpResourceToolsForMode(undefined, mcpTestMode(["mcp"])), [])
}

async function testNonMcpModeAdvertisesNothing(): Promise<void> {
	const { hub } = stubHub({})
	assert.deepEqual(mcpResourceToolsForMode(hub, mcpTestMode(["read"])), [])
}

async function testMcpModeAdvertisesBothTools(): Promise<void> {
	const { hub } = stubHub({})
	const tools = mcpResourceToolsForMode(hub, mcpTestMode(["mcp"]))
	const names = tools.map((tool) => tool.function.name)
	assert.deepEqual(names, [
		MCP_ACCESS_RESOURCE_TOOL_NAME,
		"mcp_list_resources",
	])
}

async function testNoResourceServersAdvertisesNothing(): Promise<void> {
	const { hub } = stubHub({ servers: [{ name: "tools-only", resources: [] }] })
	assert.deepEqual(mcpResourceToolsForMode(hub, mcpTestMode(["mcp"])), [])
}

async function testAllowlistFiltersResourceServers(): Promise<void> {
	const { hub } = stubHub({
		servers: [
			{ name: "files", resources: [{ uri: "file:///a.md", name: "a" }] },
		],
	})
	assert.deepEqual(
		mcpResourceToolsForMode(hub, mcpTestMode(["mcp"], ["other"])),
		[],
	)
	const tools = mcpResourceToolsForMode(hub, mcpTestMode(["mcp"], ["files"]))
	assert.equal(tools.length, 2)
}

async function testAdvertisedSchemasAreStrictCompliant(): Promise<void> {
	const { hub } = stubHub({})
	const tools: ChatTool[] = [
		...mcpResourceToolsForMode(hub, mcpTestMode(["mcp"])),
		MCP_LIST_RESOURCES_TOOL,
	]
	assertStrictChatTools(tools)
}

async function testListReturnsJsonDescriptors(): Promise<void> {
	const { hub } = stubHub({})
	const result = await handlerByName(hub, MCP_LIST_RESOURCES_TOOL_NAME)({ server_name: "files" }, testContext())
	assert.equal(result.isError, false)
	assert.deepEqual(JSON.parse(result.content), [{ uri: "file:///notes.md", name: "notes" }])
}

async function testListUnknownServerIsError(): Promise<void> {
	const { hub, calls } = stubHub({})
	const result = await handlerByName(hub, MCP_LIST_RESOURCES_TOOL_NAME)({ server_name: "ghost" }, testContext())
	assert.equal(result.isError, true)
	assert.match(result.content, /MCP resource server is unavailable: ghost/)
	assert.deepEqual(calls.listed, ["ghost"])
}

async function testListMissingServerNameIsError(): Promise<void> {
	const { hub, calls } = stubHub({})
	const result = await handlerByName(hub, MCP_LIST_RESOURCES_TOOL_NAME)({}, testContext())
	assert.equal(result.isError, true)
	assert.match(result.content, /server_name/)
	assert.deepEqual(calls.listed, [])
}

async function testReadHappyPath(): Promise<void> {
	const { hub, calls } = stubHub({})
	const result = await handlerByName(hub, MCP_ACCESS_RESOURCE_TOOL_NAME)(
		{ server_name: "files", uri: "file:///notes.md" },
		testContext(),
	)
	assert.equal(result.isError, false)
	assert.equal(result.content, "content of file:///notes.md")
	assert.deepEqual(calls.read, [{ server: "files", uri: "file:///notes.md" }])
}

async function testReadUnknownServerNeverReachesAnotherServer(): Promise<void> {
	const { hub, calls } = stubHub({})
	const result = await handlerByName(hub, MCP_ACCESS_RESOURCE_TOOL_NAME)(
		{ server_name: "ghost", uri: "file:///notes.md" },
		testContext(),
	)
	assert.equal(result.isError, true)
	assert.match(result.content, /MCP resource server is unavailable: ghost/)
	// The URI allow-list is the configured server: the read went only to
	// the named (unknown) server and never fanned out to a connected one.
	assert.deepEqual(calls.read, [{ server: "ghost", uri: "file:///notes.md" }])
}

async function testReadRejectsBarePaths(): Promise<void> {
	const { hub, calls } = stubHub({})
	for (const uri of ["", "notes.md", "/abs/path.md", "//host/share"]) {
		const result = await handlerByName(hub, MCP_ACCESS_RESOURCE_TOOL_NAME)(
			{ server_name: "files", uri },
			testContext(),
		)
		assert.equal(result.isError, true, `expected '${uri}' to be rejected`)
	}
	assert.deepEqual(calls.read, [])
}

async function testReadRejectsOverlongUri(): Promise<void> {
	const { hub, calls } = stubHub({})
	const uri = `file://${"a".repeat(MAX_MCP_RESOURCE_URI_CHARS)}`
	const result = await handlerByName(hub, MCP_ACCESS_RESOURCE_TOOL_NAME)(
		{ server_name: "files", uri },
		testContext(),
	)
	assert.equal(result.isError, true)
	assert.match(result.content, /exceeds its .* bound/)
	assert.deepEqual(calls.read, [])
}

async function testReadTruncatesLongContent(): Promise<void> {
	const long = "x".repeat(MAX_MCP_RESOURCE_TEXT_CHARS + 100)
	const { hub } = stubHub({ readImpl: () => long })
	const result = await handlerByName(hub, MCP_ACCESS_RESOURCE_TOOL_NAME)(
		{ server_name: "files", uri: "file:///big.md" },
		testContext(),
	)
	assert.equal(result.isError, false)
	assert.ok(result.content.length < long.length, "expected truncation")
	assert.match(result.content, /truncated: showing/)
	assert.match(result.content, new RegExp(`${MAX_MCP_RESOURCE_TEXT_CHARS} of ${long.length} chars`))
}

async function testReadMapsHubErrors(): Promise<void> {
	const { hub } = stubHub({
		readImpl: () => {
			throw new Error("boom")
		},
	})
	const result = await handlerByName(hub, MCP_ACCESS_RESOURCE_TOOL_NAME)(
		{ server_name: "files", uri: "file:///notes.md" },
		testContext(),
	)
	assert.equal(result.isError, true)
	assert.equal(result.content, "[MCP error] boom")
}

async function testTruncateHelperKeepsShortText(): Promise<void> {
	assert.equal(truncateMcpResourceText("short"), "short")
	assert.equal(truncateMcpResourceText("x".repeat(MAX_MCP_RESOURCE_TEXT_CHARS)).length, MAX_MCP_RESOURCE_TEXT_CHARS)
	const truncated = truncateMcpResourceText("y".repeat(MAX_MCP_RESOURCE_TEXT_CHARS + 1))
	assert.ok(truncated.endsWith(`…[truncated: showing ${MAX_MCP_RESOURCE_TEXT_CHARS} of ${MAX_MCP_RESOURCE_TEXT_CHARS + 1} chars]`))
}

const tests = [
	["resources: no hub advertises nothing", testNoHubAdvertisesNothing],
	["resources: non-mcp mode advertises nothing", testNonMcpModeAdvertisesNothing],
	["resources: mcp mode advertises access + list tools", testMcpModeAdvertisesBothTools],
	["resources: no resource servers advertises nothing", testNoResourceServersAdvertisesNothing],
	["resources: server allowlist filters resource servers", testAllowlistFiltersResourceServers],
	["resources: advertised schemas are strict-compliant", testAdvertisedSchemasAreStrictCompliant],
	["resources: list returns JSON descriptors", testListReturnsJsonDescriptors],
	["resources: list of unknown server is an error", testListUnknownServerIsError],
	["resources: list without server_name is an error", testListMissingServerNameIsError],
	["resources: read resolves the URI through the named server", testReadHappyPath],
	["resources: read of unknown server never reaches another server", testReadUnknownServerNeverReachesAnotherServer],
	["resources: read rejects bare paths", testReadRejectsBarePaths],
	["resources: read rejects overlong URIs", testReadRejectsOverlongUri],
	["resources: read truncates long content", testReadTruncatesLongContent],
	["resources: read maps hub errors to [MCP error]", testReadMapsHubErrors],
	["resources: truncate helper keeps short text intact", testTruncateHelperKeepsShortText],
] as const

runMain("mcp-resources", tests)
