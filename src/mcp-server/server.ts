/**
 * MCP server wiring for `headlesscode mcp-serve`: registers the
 * read-only native tools (see tools.ts) on the SDK McpServer and
 * connects a stdio or streamable-HTTP transport. HTTP binds loopback
 * only; the shared-daemon deployment lives in the hq agent-platform
 * (capsize-mcp-daemons, port 8335).
 */
import { createServer } from "node:http"

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { z } from "zod"

import {
	assertAllowedWorkspace, codesearchLexicalTool, codemapModuleTool,
	codemapSummaryTool, memoryFactsTool, memoryRecallTool,
} from "./tools.js"

export interface McpServeConfig {
	roots: string[]
	memoryDir?: string
}

function textResult(text: string): { content: [{ type: "text", text: string }] } {
	return { content: [{ type: "text", text }] }
}

/** Build the McpServer with every read-only tool registered. */
export function buildMcpServer(config: McpServeConfig): McpServer {
	const server = new McpServer({ name: "headlesscode", version: "1.0.0" })
	const ws = (workspace: string): string =>
		assertAllowedWorkspace(workspace, config.roots)
	server.registerTool("codesearch_lexical", {
		description:
			"Deterministic lexical code search over an allowlisted workspace (offline, no index or embedding cost).",
		inputSchema: {
			workspace: z.string(),
			query: z.string(),
			path_scope: z.string().optional(),
		},
	}, async ({ workspace, query, path_scope }) =>
		textResult(await codesearchLexicalTool(ws(workspace), query, path_scope)))
	server.registerTool("codemap_summary", {
		description:
			"Summary of a workspace's persisted codemap (module list, counts, fingerprint). Build with: headlesscode codemap --workspace <path>",
		inputSchema: { workspace: z.string() },
	}, async ({ workspace }) => textResult(codemapSummaryTool(ws(workspace))))
	server.registerTool("codemap_module", {
		description:
			"One module's codemap entry with its outgoing and incoming edges.",
		inputSchema: { workspace: z.string(), module: z.string() },
	}, async ({ workspace, module }) =>
		textResult(codemapModuleTool(ws(workspace), module)))
	server.registerTool("memory_recall", {
		description:
			"Ranked read-only recall over the local HeadlessCode memory store for one project.",
		inputSchema: {
			project: z.string(),
			query: z.string(),
			limit: z.number().int().min(1).max(50).optional(),
		},
	}, async ({ project, query, limit }) =>
		textResult(await memoryRecallTool(project, query, limit, config.memoryDir)))
	server.registerTool("memory_facts", {
		description: "Stored memory facts for one project (read-only, bounded).",
		inputSchema: { project: z.string() },
	}, async ({ project }) =>
		textResult(await memoryFactsTool(project, config.memoryDir)))
	return server
}

/** Serve over stdio (per-session spawn; used by direct consumers). */
export async function serveStdio(config: McpServeConfig): Promise<void> {
	await buildMcpServer(config).connect(new StdioServerTransport())
}

/** Serve over streamable HTTP on 127.0.0.1 (shared-daemon mode). */
export async function serveHttp(config: McpServeConfig, port: number): Promise<void> {
	// Stateless mode: one server+transport pair per request, per the
	// SDK's stateless example. Bodies are parsed here because the raw
	// node transport requires the parsed JSON as its third argument.
	const httpServer = createServer((req, res) => {
		void (async () => {
			const chunks: Buffer[] = []
			for await (const chunk of req) chunks.push(chunk as Buffer)
			const raw = Buffer.concat(chunks).toString("utf8")
			const transport = new StreamableHTTPServerTransport({
				sessionIdGenerator: undefined,
				enableJsonResponse: true,
			})
			await buildMcpServer(config).connect(transport)
			await transport.handleRequest(req, res, raw ? JSON.parse(raw) : undefined)
		})().catch(() => {
			if (!res.headersSent) res.writeHead(500)
			res.end()
		})
	})
	await new Promise<void>((resolve) => {
		httpServer.listen(port, "127.0.0.1", resolve)
	})
}
