/**
 * MCP prompt tools (#193): list + get access to prompts advertised by the
 * session's connected MCP servers, exposed with the same idiom as the
 * existing MCP resource tools (src/engine/mcp-resources.ts).
 *
 * - Exposure: `mcpPromptToolsForMode` mirrors `mcpResourceToolsForMode`
 *   (mcp-group gate + allowedMcpServers filter), and only advertises when
 *   at least one in-scope server actually exposes prompts. loop.ts
 *   registers the handlers on the executor at session start next to the
 *   per-server tool handlers and the resource handlers, and re-derives
 *   the advertised list on every mode switch.
 * - `mcp_get_prompt` takes prompt arguments as STRINGS per the MCP spec;
 *   required args are validated locally before any server call, and the
 *   server's own error is returned verbatim (bounded) otherwise.
 * - Discovery surface only: list returns metadata (name/description/args),
 *   the full template renders only on an explicit get — prompt text is
 *   never spliced into the system prompt.
 * - Safety: the prompt is only ever resolved BY the named configured
 *   server (McpHub.getPrompt looks it up among connected servers and
 *   throws for unknown names). Every get is truncated to
 *   MAX_MCP_PROMPT_TEXT_CHARS with the cut named.
 * - Lifecycle: reads ride the session hub's clients, so the existing
 *   session-end `mcpHub.dispose()` in loop.ts closes them; restricted
 *   sessions (explicit `config.tools`) never register these handlers.
 */
import { getGroupName } from "../vendor/zoo-code/src/shared/modes.js"
import type { ModeConfig } from "../vendor/zoo-code/types/index.js"
import type { McpHub, McpPromptLike } from "../vendor/zoo-code/src/services/mcp/McpHub.js"
import type { ChatTool, ToolContext, ToolHandler, ToolResult } from "./types.js"

/** Structural hub surface this module needs — satisfied by McpHub; tests use a stub. */
export type McpPromptHub = Pick<McpHub, "getServers" | "listPrompts" | "getPrompt">

/** Tool name for the headless-owned prompt-listing companion. */
export const MCP_LIST_PROMPTS_TOOL_NAME = "mcp_list_prompts" as const

/** Tool name for the headless-owned prompt-fetch companion. */
export const MCP_GET_PROMPT_TOOL_NAME = "mcp_get_prompt" as const

/** Model-facing bound for one rendered prompt (chars, not bytes). */
export const MAX_MCP_PROMPT_TEXT_CHARS = 64 * 1024

/** Headless-owned discovery companion: metadata only, never template text. */
export const MCP_LIST_PROMPTS_TOOL: ChatTool = {
	type: "function",
	function: {
		name: MCP_LIST_PROMPTS_TOOL_NAME,
		description:
			"List the prompts advertised by one connected MCP server. Prompts are server-provided reusable templates (name, description, arguments). Pass a returned name to mcp_get_prompt to render it.",
		strict: true,
		parameters: {
			type: "object",
			properties: {
				server_name: {
					type: "string",
					description: "The name of the connected MCP server whose prompts to list.",
				},
			},
			required: ["server_name"],
			additionalProperties: false,
		},
	},
}

/** Headless-owned prompt-fetch companion: renders one prompt with string args. */
export const MCP_GET_PROMPT_TOOL: ChatTool = {
	type: "function",
	function: {
		name: MCP_GET_PROMPT_TOOL_NAME,
		description:
			"Render one MCP prompt from a connected server with the given string arguments. Returns the rendered messages as JSON. Prompt arguments are strings per the MCP spec; required arguments must all be present.",
		strict: true,
		parameters: {
			type: "object",
			properties: {
				server_name: {
					type: "string",
					description: "The name of the connected MCP server providing the prompt.",
				},
				name: {
					type: "string",
					description: "The name of the prompt to render, as listed by mcp_list_prompts.",
				},
				arguments: {
					type: "string",
					description:
						'Prompt arguments as a JSON object of string values, e.g. {"topic": "caching"}. Omit entirely when the prompt takes no arguments.',
				},
			},
			required: ["server_name", "name", "arguments"],
			additionalProperties: false,
		},
	},
}

/** Truncate a rendered prompt to the model-facing bound, naming the cut. */
export function truncateMcpPromptText(text: string, maxChars: number = MAX_MCP_PROMPT_TEXT_CHARS): string {
	if (text.length <= maxChars) return text
	return `${text.slice(0, maxChars)}\n…[truncated: showing ${maxChars} of ${text.length} chars]`
}

/**
 * Prompt-tool schemas visible to a mode: the same mcp-group +
 * allowedMcpServers gate as mcpResourceToolsForMode, plus at least one
 * in-scope connected server must actually expose prompts (no dead tools).
 */
export function mcpPromptToolsForMode(hub: McpPromptHub | undefined, mode: ModeConfig): ChatTool[] {
	if (!hub || !mode.groups.some((group) => getGroupName(group) === "mcp")) return []
	const allowed = mode.allowedMcpServers
	const servers = hub.getServers().filter((server) => !allowed || allowed.includes(server.name))
	if (!servers.some((server) => (server.prompts?.length ?? 0) > 0)) return []
	return [MCP_LIST_PROMPTS_TOOL, MCP_GET_PROMPT_TOOL]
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

async function listMcpPrompts(hub: McpPromptHub, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
	let serverName: string
	try {
		serverName = requiredString(args, "server_name")
	} catch (error) {
		return mcpError(errorMessage(error))
	}
	let prompts: McpPromptLike[]
	try {
		prompts = await hub.listPrompts(serverName, ctx.signal)
	} catch (error) {
		return mcpError(errorMessage(error))
	}
	return { content: JSON.stringify(prompts, null, 2), isError: false }
}

async function getMcpPrompt(hub: McpPromptHub, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
	let serverName: string
	let name: string
	let rawArgs: string
	try {
		serverName = requiredString(args, "server_name")
		name = requiredString(args, "name")
		rawArgs = requiredString(args, "arguments")
	} catch (error) {
		return mcpError(errorMessage(error))
	}
	let parsed: Record<string, unknown>
	try {
		parsed = JSON.parse(rawArgs) as Record<string, unknown>
	} catch {
		return mcpError("'arguments' must be a JSON object of string values")
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return mcpError("'arguments' must be a JSON object of string values")
	}
	// Prompt arguments are strings per the MCP spec; anything else is a
	// model-side encoding mistake, caught before any server call.
	for (const [key, value] of Object.entries(parsed)) {
		if (typeof value !== "string") {
			return mcpError(`prompt argument '${key}' must be a string`)
		}
	}
	let text: string
	try {
		text = await hub.getPrompt(serverName, name, parsed as Record<string, string>, ctx.signal)
	} catch (error) {
		return mcpError(errorMessage(error))
	}
	return { content: truncateMcpPromptText(text), isError: false }
}

/**
 * Executor handlers for the advertised prompt tools, in the same shape
 * loop.ts registers the per-server MCP function tools
 * (`(args, ctx) => ({ content, isError })` with `[MCP error]` mapping).
 */
export function mcpPromptHandlers(hub: McpPromptHub): Array<{ name: string; handler: ToolHandler }> {
	return [
		{ name: MCP_LIST_PROMPTS_TOOL_NAME, handler: (args, ctx) => listMcpPrompts(hub, args, ctx) },
		{ name: MCP_GET_PROMPT_TOOL_NAME, handler: (args, ctx) => getMcpPrompt(hub, args, ctx) },
	]
}
