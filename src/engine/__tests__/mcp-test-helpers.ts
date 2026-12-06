/**
 * Shared test fixtures for MCP resource and prompt unit tests.
 */
import assert from "node:assert/strict"

import type { ModeConfig } from "../../vendor/zoo-code/types/index.js"
import type { ChatTool, ToolContext, ToolHandler } from "../types.js"

/** Build a minimal ModeConfig for MCP exposure tests. */
export function mcpTestMode(
	groups: ModeConfig["groups"],
	allowedMcpServers?: string[],
): ModeConfig {
	return {
		slug: "test-mode",
		name: "Test Mode",
		roleDefinition: "Test role.",
		groups,
		...(allowedMcpServers === undefined ? {} : { allowedMcpServers }),
	}
}

/** Build a minimal ToolContext stub. */
export function mcpTestContext(): ToolContext {
	return { signal: undefined } as unknown as ToolContext
}

/** Pick one registered handler by name or fail loudly. */
export function findMcpHandler(
	handlers: Array<{ name: string; handler: ToolHandler }>,
	name: string,
): ToolHandler {
	const entry = handlers.find((candidate) => candidate.name === name)
	assert.ok(entry, `expected a ${name} handler`)
	return entry.handler
}

/** Assert every strict ChatTool marks all properties as required. */
export function assertStrictChatTools(tools: ChatTool[]): void {
	for (const tool of tools) {
		assert.equal(tool.type, "function")
		if (!tool.function.strict) continue
		const params = tool.function.parameters ?? {}
		const props = (params.properties as Record<string, unknown>) ?? {}
		const required = new Set((params.required as string[]) ?? [])
		for (const property of Object.keys(props)) {
			assert.ok(
				required.has(property),
				`${tool.function.name}: '${property}' must be required`,
			)
		}
	}
}
