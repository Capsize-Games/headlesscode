/**
 * Headless MCP client hub.
 *
 * The upstream VS Code hub is replaced by this runtime-neutral client. It
 * reads only the user-owned configuration path, avoiding execution of MCP
 * commands supplied by an untrusted workspace.
 */
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { buildMcpToolName, normalizeMcpToolName, toolNamesMatch } from "../../utils/mcp-name.js"

export interface McpToolLike {
	name: string
	description?: string
	inputSchema?: unknown
	enabledForPrompt?: boolean
}

export interface McpResourceLike {
	uri: string
	name: string
	description?: string
	mimeType?: string
}

export interface McpServerLike {
	name: string
	tools?: McpToolLike[]
	resources?: McpResourceLike[]
}

interface StdioServerConfig {
	type?: "stdio"
	command: string
	args?: string[]
	cwd?: string
	env?: Record<string, string>
}

interface HttpServerConfig {
	type: "http" | "streamable-http"
	url: string
	headers?: Record<string, string>
}

type ServerConfig = StdioServerConfig | HttpServerConfig

interface ConnectedServer extends McpServerLike {
	client: Client
	toolNames: Set<string>
}

interface McpConfig {
	mcpServers?: Record<string, ServerConfig>
}

const DEFAULT_CONFIG = resolve(homedir(), ".config/capsize-agent/mcp.json")
const MAX_SERVERS = 12
const MAX_TOOLS_PER_SERVER = 100
const MAX_RESOURCES_PER_SERVER = 100

function expandEnvironment(value: string): string {
	return value.replace(/\$\{([A-Z0-9_]+)\}/g, (_match, key: string) => process.env[key] ?? "")
}

function expandRecord(values: Record<string, string> = {}): Record<string, string> {
	return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, expandEnvironment(value)]))
}

function isHttpConfig(config: ServerConfig): config is HttpServerConfig {
	return config.type === "http" || config.type === "streamable-http"
}

function parseConfig(raw: string): McpConfig {
	const parsed: unknown = JSON.parse(raw)
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("MCP config must be a JSON object")
	}
	const servers = (parsed as McpConfig).mcpServers
	if (servers !== undefined && (typeof servers !== "object" || servers === null || Array.isArray(servers))) {
		throw new Error("mcpServers must be an object")
	}
	return parsed as McpConfig
}

/** Runtime connections and tool-call routing for one HeadlessCode session. */
export class McpHub {
	private readonly servers: ConnectedServer[] = []
	private readonly errors: string[] = []
	private closed = false

	static async connect(configPath = process.env.HEADLESSCODE_MCP_CONFIG ?? DEFAULT_CONFIG): Promise<McpHub> {
		const hub = new McpHub()
		let raw: string
		try {
			raw = await readFile(configPath, "utf8")
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return hub
			hub.errors.push(`Could not read ${configPath}: ${String(error)}`)
			return hub
		}

		try {
			const config = parseConfig(raw)
			const entries = Object.entries(config.mcpServers ?? {})
			if (entries.length > MAX_SERVERS) throw new Error(`At most ${MAX_SERVERS} MCP servers are allowed`)
			for (const [name, server] of entries) await hub.connectServer(name, server)
		} catch (error) {
			hub.errors.push(`Invalid MCP configuration: ${String(error)}`)
		}
		return hub
	}

	private async connectServer(name: string, config: ServerConfig): Promise<void> {
		const client = new Client({ name: "headlesscode", version: "1.2.2" })
		try {
			if (isHttpConfig(config)) {
				const transport = new StreamableHTTPClientTransport(new URL(config.url), {
					requestInit: { headers: expandRecord(config.headers) },
				})
				await client.connect(transport)
			} else {
				if (!config.command?.trim()) throw new Error("stdio server requires a command")
				const transport = new StdioClientTransport({
					command: expandEnvironment(config.command),
					args: (config.args ?? []).map(expandEnvironment),
					cwd: config.cwd ? expandEnvironment(config.cwd) : undefined,
					env: expandRecord(config.env),
					stderr: "pipe",
				})
				await client.connect(transport)
			}
			const result = await client.listTools()
			if (result.tools.length > MAX_TOOLS_PER_SERVER) {
				throw new Error(`Server exposes more than ${MAX_TOOLS_PER_SERVER} tools`)
			}
			// Resources are capability-gated: a server that never
			// advertises the resources capability simply exposes none,
			// and its tools keep working. A server that DOES advertise
			// resources but fails to list them is treated like the
			// tools-listing failure above — the server is unavailable.
			let resources: McpResourceLike[] = []
			if (client.getServerCapabilities()?.resources) {
				const listed = await client.listResources({}, undefined)
				if (listed.resources.length > MAX_RESOURCES_PER_SERVER) {
					throw new Error(`Server exposes more than ${MAX_RESOURCES_PER_SERVER} resources`)
				}
				resources = listed.resources.map((resource) => ({
					uri: resource.uri,
					name: resource.name,
					description: resource.description,
					mimeType: resource.mimeType,
				}))
			}
			this.servers.push({
				name,
				client,
				tools: result.tools.map((tool) => ({
					name: tool.name,
					description: tool.description,
					inputSchema: tool.inputSchema,
				})),
				toolNames: new Set(result.tools.map((tool) => tool.name)),
				resources,
			})
		} catch (error) {
			this.errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
			await client.close().catch(() => undefined)
		}
	}

	getServers(): McpServerLike[] {
		return this.servers
	}

	getConnectionErrors(): string[] {
		return [...this.errors]
	}

	async callTool(serverName: string, toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
		const server = this.servers.find((candidate) => candidate.name === serverName)
		if (!server || !server.toolNames.has(toolName)) {
			throw new Error(`MCP tool is unavailable: ${serverName}/${toolName}`)
		}
		if (this.closed) throw new Error("MCP connection is unavailable")
		if (signal?.aborted) throw new Error("MCP tool call aborted")
		let result
		try {
			result = await server.client.callTool(
				{ name: toolName, arguments: args },
				undefined,
				{ signal },
			)
		} finally {
			// Let the SDK send notifications/cancelled while the transport is
			// still open, then close owned clients to stop a server that ignores
			// cancellation. Disposing directly from an earlier abort listener
			// could close stdio before the SDK sends that notification.
			if (signal?.aborted) await this.dispose()
		}
		const content: unknown = result.content
		const text = Array.isArray(content)
			? content.map((item: unknown) => {
					if (typeof item !== "object" || item === null) return "[non-text result]"
					const block = item as { type?: unknown; text?: unknown }
					return block.type === "text" && typeof block.text === "string"
						? block.text
						: `[${String(block.type ?? "unknown")} result]`
				}).join("\n")
			: ""
		if (result.isError) throw new Error(text || "MCP tool returned an error")
		if (result.structuredContent !== undefined) return JSON.stringify(result.structuredContent)
		return text || "MCP tool returned no text"
	}

	async callFunctionTool(functionName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
		const normalized = normalizeMcpToolName(functionName)
		for (const server of this.servers) {
			for (const toolName of server.toolNames) {
				if (toolNamesMatch(buildMcpToolName(server.name, toolName), normalized)) {
					return this.callTool(server.name, toolName, args, signal)
				}
			}
		}
		throw new Error(`MCP tool is unavailable: ${functionName}`)
	}

	/**
	 * Live resource listing for one CONNECTED configured server. The
	 * server name is the allow-list: an unknown or failed server name
	 * throws instead of reaching any other server or the network.
	 */
	async listResources(serverName: string, signal?: AbortSignal): Promise<McpResourceLike[]> {
		const server = this.servers.find((candidate) => candidate.name === serverName)
		if (!server) {
			throw new Error(`MCP resource server is unavailable: ${serverName}`)
		}
		if (this.closed) throw new Error("MCP connection is unavailable")
		if (signal?.aborted) throw new Error("MCP resource listing aborted")
		let result
		try {
			if (!server.client.getServerCapabilities()?.resources) return []
			result = await server.client.listResources({}, signal ? { signal } : undefined)
		} finally {
			// Same cancellation contract as callTool: let the SDK send
			// notifications/cancelled while the transport is still open,
			// then close owned clients to stop a server that ignores
			// cancellation.
			if (signal?.aborted) await this.dispose()
		}
		if (result.resources.length > MAX_RESOURCES_PER_SERVER) {
			throw new Error(`Server exposes more than ${MAX_RESOURCES_PER_SERVER} resources`)
		}
		return result.resources.map((resource) => ({
			uri: resource.uri,
			name: resource.name,
			description: resource.description,
			mimeType: resource.mimeType,
		}))
	}

	/**
	 * Read one resource URI THROUGH the named connected server. The URI is
	 * never fetched directly: only the named configured server resolves it,
	 * so a URI cannot pull content from any other server or host. Returns
	 * the contents rendered as text (binary blobs become a short
	 * descriptor); truncation to the model-facing bound happens in the
	 * headless resource tools (src/engine/mcp-resources.ts).
	 */
	async readResource(serverName: string, uri: string, signal?: AbortSignal): Promise<string> {
		const server = this.servers.find((candidate) => candidate.name === serverName)
		if (!server) {
			throw new Error(`MCP resource server is unavailable: ${serverName}`)
		}
		if (this.closed) throw new Error("MCP connection is unavailable")
		if (signal?.aborted) throw new Error("MCP resource read aborted")
		let result
		try {
			result = await server.client.readResource({ uri }, signal ? { signal } : undefined)
		} finally {
			if (signal?.aborted) await this.dispose()
		}
		const contents: unknown = result.contents
		if (!Array.isArray(contents)) return ""
		return contents.map((entry: unknown) => {
			if (typeof entry === "object" && entry !== null && "text" in entry && typeof entry.text === "string") {
				return entry.text
			}
			if (typeof entry === "object" && entry !== null && "blob" in entry) {
				const mime = "mimeType" in entry && typeof entry.mimeType === "string" ? entry.mimeType : "unknown type"
				const size = typeof entry.blob === "string" ? entry.blob.length : 0
				return `[binary blob (${mime}, ${size} base64 chars) — content omitted]`
			}
			return "[unknown resource content]"
		}).join("\n")
	}

	async dispose(): Promise<void> {
		if (this.closed) return
		this.closed = true
		await Promise.all(this.servers.map((server) => server.client.close().catch(() => undefined)))
		this.servers.length = 0
	}
}
