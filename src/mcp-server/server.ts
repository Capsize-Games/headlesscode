/**
 * MCP server wiring for `headlesscode mcp-serve` (stdio and 127.0.0.1 HTTP).
 * Shared-daemon deployment lives in hq agent-platform (port 8335).
 */
import * as crypto from "node:crypto"
import {
	createServer, type IncomingMessage, type Server, type ServerResponse,
} from "node:http"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { z } from "zod"
import {
	assertAllowedWorkspace, codesearchLexicalTool, codemapModuleTool,
	codemapSummaryTool, memoryFactsTool, memoryRecallTool,
} from "./tools.js"

export const MAX_BODY_BYTES = 1_048_576
const MCP_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"])

export interface McpServeConfig {
	roots: string[]
	memoryDir?: string
	token?: string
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

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store",
	})
	res.end(JSON.stringify(body))
}

function isMcpLoopbackHost(host: string | undefined, port: number): boolean {
	if (!host) return false
	try {
		const u = new URL(`http://${host}`)
		return MCP_LOOPBACK_HOSTS.has(u.hostname) &&
			!u.username && !u.password && u.port === String(port)
	} catch {
		return false
	}
}

function isMcpLoopbackOrigin(
	origin: string | undefined, port: number,
): boolean {
	if (origin === undefined) return true
	try {
		const u = new URL(origin)
		return (
			u.protocol === "http:" && MCP_LOOPBACK_HOSTS.has(u.hostname) &&
			u.port === String(port) && !u.username && !u.password &&
			u.pathname === "/" && !u.search && !u.hash
		)
	} catch {
		return false
	}
}

function mcpTokenMatches(
	authHeader: string | undefined,
	token: string,
): boolean {
	const actual = Buffer.from(authHeader ?? "", "utf8")
	const expected = Buffer.from(`Bearer ${token}`, "utf8")
	return (
		actual.length === expected.length &&
		crypto.timingSafeEqual(actual, expected)
	)
}

type BodyParseResult =
	| { ok: true; value: unknown }
	| { ok: false; status: number; message: string }

function parseMcpJsonText(raw: string): BodyParseResult {
	if (!raw) return { ok: true, value: undefined }
	try {
		return { ok: true, value: JSON.parse(raw) }
	} catch {
		return { ok: false, status: 400, message: "invalid JSON body" }
	}
}

async function readMcpJsonBody(req: IncomingMessage): Promise<BodyParseResult> {
	const ct = req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase()
	if (ct !== "application/json") {
		return {
			ok: false,
			status: 403,
			message: "Content-Type: application/json is required",
		}
	}
	const decl = req.headers["content-length"]
	if (
		decl !== undefined &&
		(!/^\d+$/.test(decl) || Number(decl) > MAX_BODY_BYTES)
	) {
		return { ok: false, status: 413, message: "request body too large" }
	}
	return readBoundedMcpStream(req)
}

async function readBoundedMcpStream(
	req: IncomingMessage,
): Promise<BodyParseResult> {
	const chunks: Buffer[] = []
	let total = 0
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
		total += buf.length
		if (total > MAX_BODY_BYTES) {
			return { ok: false, status: 413, message: "request body too large" }
		}
		chunks.push(buf)
	}
	return parseMcpJsonText(Buffer.concat(chunks).toString("utf8"))
}

async function dispatchMcpRequest(
	req: IncomingMessage,
	res: ServerResponse,
	config: McpServeConfig,
	body: unknown,
): Promise<void> {
	const transport = new StreamableHTTPServerTransport({
		sessionIdGenerator: undefined,
		enableJsonResponse: true,
	})
	await buildMcpServer(config).connect(transport)
	await transport.handleRequest(req, res, body)
}

function authorizeMcpRequest(
	req: IncomingMessage, res: ServerResponse,
	config: McpServeConfig, port: number,
): boolean {
	if (!isMcpLoopbackHost(req.headers.host, port)) {
		sendJson(res, 403, { error: "host is not allowed" })
		return false
	}
	if (!isMcpLoopbackOrigin(req.headers.origin, port)) {
		sendJson(res, 403, { error: "origin is not allowed" })
		return false
	}
	const envTok = process.env.HEADLESSCODE_MCP_TOKEN?.trim()
	const token = config.token?.trim() || envTok
	if (token && !mcpTokenMatches(req.headers.authorization, token)) {
		sendJson(res, 401, { error: "unauthorized" })
		return false
	}
	return true
}

async function handleMcpHttpRequest(
	req: IncomingMessage,
	res: ServerResponse,
	config: McpServeConfig,
	port: number,
): Promise<void> {
	if (!authorizeMcpRequest(req, res, config, port)) return
	const parsed = await readMcpJsonBody(req)
	if (!parsed.ok) {
		if (parsed.status === 413) res.setHeader("connection", "close")
		sendJson(res, parsed.status, { error: parsed.message })
		if (parsed.status === 413) req.resume()
		return
	}
	await dispatchMcpRequest(req, res, config, parsed.value)
}

/** Serve over streamable HTTP on 127.0.0.1 (shared-daemon mode). */
export async function serveHttp(
	config: McpServeConfig,
	port: number,
): Promise<Server> {
	let boundPort = port
	const httpServer = createServer((req, res) => {
		void handleMcpHttpRequest(req, res, config, boundPort).catch(() => {
			if (!res.headersSent) res.writeHead(500)
			res.end()
		})
	})
	await new Promise<void>((resolve) => {
		httpServer.listen(port, "127.0.0.1", () => {
			const addr = httpServer.address()
			if (addr && typeof addr === "object") boundPort = addr.port
			resolve()
		})
	})
	return httpServer
}
