/**
 * MCP prompt tools (#193): list + get access to prompts advertised by the
 * session's connected MCP servers (see src/engine/mcp-resources.ts).
 */
import type { ModeConfig } from "../vendor/zoo-code/types/index.js"
import type { McpHub } from "../vendor/zoo-code/src/services/mcp/McpHub.js"
import {
	buildMcpListTool,
	mcpError,
	mcpErrorMessage,
	mcpServersForMode,
	requiredMcpString,
	runMcpServerList,
	truncateMcpText,
} from "./mcp-tool-helpers.js"
import type { ChatTool, ToolContext, ToolHandler, ToolResult } from "./types.js"

/** Structural hub surface this module needs (tests use a stub). */
export type McpPromptHub = Pick<
	McpHub,
	"getServers" | "listPrompts" | "getPrompt"
>

/** Tool name for the headless-owned prompt-listing companion. */
export const MCP_LIST_PROMPTS_TOOL_NAME = "mcp_list_prompts" as const

/** Tool name for the headless-owned prompt-fetch companion. */
export const MCP_GET_PROMPT_TOOL_NAME = "mcp_get_prompt" as const

/** Model-facing bound for one rendered prompt (chars, not bytes). */
export const MAX_MCP_PROMPT_TEXT_CHARS = 64 * 1024

/** Headless-owned discovery companion: metadata only, never template text. */
export const MCP_LIST_PROMPTS_TOOL: ChatTool = buildMcpListTool(
	MCP_LIST_PROMPTS_TOOL_NAME,
	"List prompts advertised by one connected MCP server (name, " +
		"description, arguments). Pass a name to mcp_get_prompt to render.",
	"The name of the connected MCP server whose prompts to list.",
)

/** Headless-owned prompt-fetch companion: renders one prompt with strings. */
export const MCP_GET_PROMPT_TOOL: ChatTool = {
	type: "function",
	function: {
		name: MCP_GET_PROMPT_TOOL_NAME,
		description:
			"Render one MCP prompt from a connected server with string " +
			"arguments. Returns rendered messages as JSON.",
		strict: true,
		parameters: {
			type: "object",
			properties: {
				server_name: {
					type: "string",
					description:
						"The name of the connected MCP server providing the prompt.",
				},
				name: {
					type: "string",
					description:
						"The name of the prompt to render, from mcp_list_prompts.",
				},
				arguments: {
					type: "string",
					description:
						"Prompt arguments as a JSON object of string values, " +
						'e.g. {"topic": "caching"}.',
				},
			},
			required: ["server_name", "name", "arguments"],
			additionalProperties: false,
		},
	},
}

/** Truncate a rendered prompt to the model-facing bound, naming the cut. */
export function truncateMcpPromptText(
	text: string,
	maxChars: number = MAX_MCP_PROMPT_TEXT_CHARS,
): string {
	return truncateMcpText(text, maxChars)
}

/** Prompt-tool schemas visible to a mode when servers expose prompts. */
export function mcpPromptToolsForMode(
	hub: McpPromptHub | undefined,
	mode: ModeConfig,
): ChatTool[] {
	const servers = mcpServersForMode(hub, mode)
	if (!servers.some((server) => (server.prompts?.length ?? 0) > 0)) return []
	return [MCP_LIST_PROMPTS_TOOL, MCP_GET_PROMPT_TOOL]
}

async function listMcpPrompts(
	hub: McpPromptHub,
	args: Record<string, unknown>,
	ctx: ToolContext,
): Promise<ToolResult> {
	return runMcpServerList(args, (server) =>
		hub.listPrompts(server, ctx.signal),
	)
}

function parsePromptArgsJson(rawArgs: string): Record<string, string> {
	let parsed: Record<string, unknown>
	try {
		parsed = JSON.parse(rawArgs) as Record<string, unknown>
	} catch {
		throw new Error("'arguments' must be a JSON object of string values")
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("'arguments' must be a JSON object of string values")
	}
	for (const [key, value] of Object.entries(parsed)) {
		if (typeof value !== "string") {
			throw new Error(`prompt argument '${key}' must be a string`)
		}
	}
	return parsed as Record<string, string>
}

async function getMcpPrompt(
	hub: McpPromptHub,
	args: Record<string, unknown>,
	ctx: ToolContext,
): Promise<ToolResult> {
	try {
		const serverName = requiredMcpString(args, "server_name")
		const name = requiredMcpString(args, "name")
		const rawArgs = requiredMcpString(args, "arguments")
		const promptArgs = parsePromptArgsJson(rawArgs)
		const text = await hub.getPrompt(serverName, name, promptArgs, ctx.signal)
		return { content: truncateMcpPromptText(text), isError: false }
	} catch (error) {
		return mcpError(mcpErrorMessage(error))
	}
}

/** Executor handlers for the advertised prompt tools. */
export function mcpPromptHandlers(
	hub: McpPromptHub,
): Array<{ name: string; handler: ToolHandler }> {
	return [
		{
			name: MCP_LIST_PROMPTS_TOOL_NAME,
			handler: (args, ctx) => listMcpPrompts(hub, args, ctx),
		},
		{
			name: MCP_GET_PROMPT_TOOL_NAME,
			handler: (args, ctx) => getMcpPrompt(hub, args, ctx),
		},
	]
}
