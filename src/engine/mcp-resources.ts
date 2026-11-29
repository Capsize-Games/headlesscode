/**
 * MCP resource tools (#192): list + read access to resources advertised by
 * the session's connected MCP servers, exposed with the same idiom as the
 * existing MCP function tools.
 *
 * - Exposure: `mcpResourceToolsForMode` mirrors `mcpToolsForMode` in
 *   prompt.ts (mcp-group gate + allowedMcpServers filter), and only
 *   advertises when at least one in-scope server actually exposes
 *   resources. loop.ts registers the handlers on the executor at session
 *   start next to the per-server tool handlers, and re-derives the
 *   advertised list on every mode switch.
 * - `access_mcp_resource` reuses the vendored schema (strict:true, every
 *   property required — see the strict-mode guard in
 *   src/engine/__tests__/prompt.test.ts); `mcp_list_resources` is the
 *   headless-owned discovery companion with the same strict shape.
 * - Safety: the URI is only ever resolved BY the named configured server
 *   (McpHub.readResource looks the server up among connected servers and
 *   throws for unknown names — the server name is the allow-list). The
 *   handler additionally rejects empty, overlong, or scheme-less URIs, and
 *   truncates every read to MAX_MCP_RESOURCE_TEXT_CHARS.
 * - Lifecycle: reads ride the session hub's clients, so the existing
 *   session-end `mcpHub.dispose()` in loop.ts closes them; restricted
 *   sessions (explicit `config.tools`) never register these handlers.
 */
import accessMcpResource from "../vendor/zoo-code/src/core/prompts/tools/native-tools/access_mcp_resource.js"
import { getGroupName } from "../vendor/zoo-code/src/shared/modes.js"
import type { ModeConfig } from "../vendor/zoo-code/types/index.js"
import type { McpHub, McpResourceLike } from "../vendor/zoo-code/src/services/mcp/McpHub.js"
import type { ChatTool, ToolContext, ToolHandler, ToolResult } from "./types.js"

/** Structural hub surface this module needs — satisfied by McpHub; tests use a stub. */
export type McpResourceHub = Pick<McpHub, "getServers" | "listResources" | "readResource">

/** Tool name for the headless-owned resource-discovery companion. */
export const MCP_LIST_RESOURCES_TOOL_NAME = "mcp_list_resources" as const

/** Vendored read schema's tool name (kept as a const so loop/tests share it). */
export const MCP_ACCESS_RESOURCE_TOOL_NAME = "access_mcp_resource" as const

/** Model-facing bound for one resource read (chars, not bytes). */
export const MAX_MCP_RESOURCE_TEXT_CHARS = 64 * 1024

/** Upper bound for a resource URI argument (chars). */
export const MAX_MCP_RESOURCE_URI_CHARS = 2048

/** Absolute URIs only (`file:///…`, `server://…`); bare paths/URLs are rejected. */
export const MCP_RESOURCE_URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/

/** Headless-owned discovery companion to the vendored `access_mcp_resource`. */
export const MCP_LIST_RESOURCES_TOOL: ChatTool = {
	type: "function",
	function: {
		name: MCP_LIST_RESOURCES_TOOL_NAME,
		description:
			"List the resources advertised by one connected MCP server. Resources are server-provided data sources (files, API responses, system information) usable as context. Pass a returned URI to access_mcp_resource to read it.",
		strict: true,
		parameters: {
			type: "object",
			properties: {
				server_name: {
					type: "string",
					description: "The name of the connected MCP server whose resources to list.",
				},
			},
			required: ["server_name"],
			additionalProperties: false,
		},
	},
}

/** Truncate a rendered resource to the model-facing bound, naming the cut. */
export function truncateMcpResourceText(text: string, maxChars: number = MAX_MCP_RESOURCE_TEXT_CHARS): string {
	if (text.length <= maxChars) return text
	return `${text.slice(0, maxChars)}\n…[truncated: showing ${maxChars} of ${text.length} chars]`
}

/**
 * Resource-tool schemas visible to a mode: the same mcp-group +
 * allowedMcpServers gate as mcpToolsForMode, plus at least one in-scope
 * connected server must actually expose resources (no dead tools).
 */
export function mcpResourceToolsForMode(hub: McpResourceHub | undefined, mode: ModeConfig): ChatTool[] {
	if (!hub || !mode.groups.some((group) => getGroupName(group) === "mcp")) return []
	const allowed = mode.allowedMcpServers
	const servers = hub.getServers().filter((server) => !allowed || allowed.includes(server.name))
	if (!servers.some((server) => (server.resources?.length ?? 0) > 0)) return []
	return [accessMcpResource as unknown as ChatTool, MCP_LIST_RESOURCES_TOOL]
}

function mcpError(message: string): ToolResult {
	return { content: `[MCP error] ${message}`, isError: true }
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

function requiredString(args: Record<string, unknown>, name: string): string {
	const value = args[name]
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`'${name}' must be a non-empty string`)
	}
	return value
}

async function readMcpResource(hub: McpResourceHub, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
	let serverName: string
	let uri: string
	try {
		serverName = requiredString(args, "server_name")
		uri = requiredString(args, "uri")
		if (uri.length > MAX_MCP_RESOURCE_URI_CHARS) {
			throw new Error(`'uri' exceeds its ${MAX_MCP_RESOURCE_URI_CHARS}-char bound`)
		}
		if (!MCP_RESOURCE_URI_SCHEME.test(uri)) {
			throw new Error(`'uri' must be an absolute URI with a scheme (e.g. "file:///path" or "server://name")`)
		}
	} catch (error) {
		return mcpError(errorMessage(error))
	}
	try {
		const text = await hub.readResource(serverName, uri, ctx.signal)
		return { content: truncateMcpResourceText(text), isError: false }
	} catch (error) {
		return mcpError(errorMessage(error))
	}
}

async function listMcpResources(hub: McpResourceHub, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
	let serverName: string
	try {
		serverName = requiredString(args, "server_name")
	} catch (error) {
		return mcpError(errorMessage(error))
	}
	let resources: McpResourceLike[]
	try {
		resources = await hub.listResources(serverName, ctx.signal)
	} catch (error) {
		return mcpError(errorMessage(error))
	}
	return { content: JSON.stringify(resources, null, 2), isError: false }
}

/**
 * Executor handlers for the advertised resource tools, in the same shape
 * loop.ts registers the per-server MCP function tools
 * (`(args, ctx) => ({ content, isError })` with `[MCP error]` mapping).
 */
export function mcpResourceHandlers(hub: McpResourceHub): Array<{ name: string; handler: ToolHandler }> {
	return [
		{ name: MCP_ACCESS_RESOURCE_TOOL_NAME, handler: (args, ctx) => readMcpResource(hub, args, ctx) },
		{ name: MCP_LIST_RESOURCES_TOOL_NAME, handler: (args, ctx) => listMcpResources(hub, args, ctx) },
	]
}
