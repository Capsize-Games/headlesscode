/**
 * `headlesscode mcp-serve` subcommand — expose HeadlessCode's native
 * read-only tools (codesearch, codemap, memory) as an MCP server so
 * every agent (muse, Claude Code, Codex) can use them without a
 * HeadlessCode session. See src/mcp-server/tools.ts for the allowlist
 * model; HTTP mode binds loopback only and is how the shared fleet
 * daemon runs (hq agent-platform capsize-mcp-daemons, port 8335).
 */
import { allowedRoots } from "./tools.js"
import { serveHttp, serveStdio } from "./server.js"

const MCP_SERVE_USAGE = `headlesscode mcp-serve — MCP server for native read-only tools

Usage:
  headlesscode mcp-serve [--transport stdio|streamable-http] [--port <n>]
                         [--memory-dir <path>]

Options:
  --transport <t>   stdio (default) or streamable-http (loopback only)
  --port <n>        HTTP port (default 8335; streamable-http only)
  --memory-dir <p>  Memory store dir (default ~/.local/share/headlesscode/memory)
  --help            Show this help and exit

Tools: codesearch_lexical, codemap_summary, codemap_module,
memory_recall, memory_facts. All read-only. Workspace arguments must
sit under $HEADLESSCODE_MCP_ROOTS (default ~/Projects:~/PrivateProjects).
`

export interface McpServeOptions {
	transport: "stdio" | "streamable-http"
	port: number
	memoryDir?: string
}

/** Parse mcp-serve argv; throws on unknown or malformed options. */
export function parseMcpServeArgs(argv: string[]): McpServeOptions {
	const options: McpServeOptions = { transport: "stdio", port: 8335 }
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]
		if (arg === "--transport") {
			const value = argv[++i]
			if (value !== "stdio" && value !== "streamable-http") {
				throw new Error(`--transport must be stdio|streamable-http (got ${value})`)
			}
			options.transport = value
		} else if (arg === "--port") {
			options.port = Number(argv[++i])
			if (!Number.isInteger(options.port) || options.port < 1) {
				throw new Error("--port must be a positive integer")
			}
		} else if (arg === "--memory-dir") {
			options.memoryDir = argv[++i]
		} else {
			throw new Error(`unknown mcp-serve option: ${arg}`)
		}
	}
	return options
}

/** Entry point dispatched from src/cli.ts; resolves to an exit code. */
export async function mcpServeMain(argv: string[]): Promise<number> {
	if (argv.includes("--help")) {
		process.stdout.write(MCP_SERVE_USAGE)
		return 0
	}
	let options: McpServeOptions
	try {
		options = parseMcpServeArgs(argv)
	} catch (error) {
		process.stderr.write(`mcp-serve: ${error instanceof Error ? error.message : String(error)}\n`)
		return 2
	}
	const config = { roots: allowedRoots(), memoryDir: options.memoryDir }
	if (options.transport === "streamable-http") {
		await serveHttp(config, options.port)
	} else {
		await serveStdio(config)
	}
	return 0
}
