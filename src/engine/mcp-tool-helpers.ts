/**
 * Shared helpers for MCP resource and prompt companion tools.
 */
import { getGroupName } from "../vendor/zoo-code/src/shared/modes.js"
import type { ModeConfig } from "../vendor/zoo-code/types/index.js"
import type { McpHub } from "../vendor/zoo-code/src/services/mcp/McpHub.js"
import type { ChatTool, ToolResult } from "./types.js"

/** Structural hub slice needed for mode-level capability discovery. */
export type McpServerListHub = Pick<McpHub, "getServers">

/** One server entry returned by `McpHub.getServers()`. */
export type McpServerSummary = ReturnType<McpHub["getServers"]>[number]

/** Build a strict-mode single-server discovery ChatTool schema. */
export function buildMcpListTool(
	name: string, description: string, paramDescription: string,
): ChatTool {
	const prop = { type: "string", description: paramDescription }
	return {
		type: "function",
		function: {
			name,
			description,
			strict: true,
			parameters: {
				type: "object",
				properties: { server_name: prop },
				required: ["server_name"],
				additionalProperties: false,
			},
		},
	}
}

/** Return connected MCP servers allowed for `mode` (or [] if mcp disabled). */
export function mcpServersForMode(
	hub: McpServerListHub | undefined,
	mode: ModeConfig,
): McpServerSummary[] {
	const hasMcp = mode.groups.some((group) => getGroupName(group) === "mcp")
	if (!hub || !hasMcp) return []
	const allowed = mode.allowedMcpServers
	return hub
		.getServers()
		.filter((server) => !allowed || allowed.includes(server.name))
}

/** Truncate rendered MCP text to `maxChars`, naming the cut. */
export function truncateMcpText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text
	const cut = text.slice(0, maxChars)
	return `${cut}\n…[truncated: showing ${maxChars} of ${text.length} chars]`
}

/** Format an MCP tool error result. */
export function mcpError(message: string): ToolResult {
	return { content: `[MCP error] ${message}`, isError: true }
}

/** Extract a human-readable message from an unknown thrown value. */
export function mcpErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

/** Extract a required non-empty string field from tool args. */
export function requiredMcpString(
	args: Record<string, unknown>,
	name: string,
): string {
	const value = args[name]
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`'${name}' must be a non-empty string`)
	}
	return value
}

/**
 * Validate `server_name`, invoke `fetchItems`, and format as JSON ToolResult.
 */
export async function runMcpServerList<T>(
	args: Record<string, unknown>,
	fetchItems: (serverName: string) => Promise<T[]>,
): Promise<ToolResult> {
	try {
		const serverName = requiredMcpString(args, "server_name")
		const items = await fetchItems(serverName)
		return { content: JSON.stringify(items, null, 2), isError: false }
	} catch (error) {
		return mcpError(mcpErrorMessage(error))
	}
}
