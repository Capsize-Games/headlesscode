/**
 * Read-only tool implementations for `headlesscode mcp-serve`.
 *
 * Every tool is read-only: codesearch runs the deterministic lexical
 * search over an allowed workspace, codemap reads the persisted
 * codemap.json from the central project store, memory reads the local
 * memory store. Nothing here writes, indexes, or spends embedding
 * credits. Workspaces are gated by an allowlist of roots
 * ($HEADLESSCODE_MCP_ROOTS, default ~/Projects:~/PrivateProjects),
 * mirroring the local-git MCP approved-roots model.
 */
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

import { loadCodemap } from "../codemap/lock.js"
import { lexicalSearch } from "../codesearch/lexical.js"
import { LocalMemoryStore } from "../memory/local.js"
import { resolveWithinWorkspace } from "../tools/paths.js"

export const MAX_MODULES_LISTED = 200
export const MAX_FACTS_LISTED = 100
export const DEFAULT_MEMORY_DIR = path.join(
	os.homedir(), ".local", "share", "headlesscode", "memory",
)

function canonicalRoot(root: string): string {
	const resolved = path.resolve(root)
	try {
		return fs.realpathSync(resolved)
	} catch {
		return resolved
	}
}

/** Allowlisted workspace roots from $HEADLESSCODE_MCP_ROOTS. */
export function allowedRoots(env: NodeJS.ProcessEnv = process.env): string[] {
	const raw = env.HEADLESSCODE_MCP_ROOTS
	const roots = raw ? raw.split(":").filter(Boolean) : [
		path.join(os.homedir(), "Projects"),
		path.join(os.homedir(), "PrivateProjects"),
	]
	return roots.map(canonicalRoot)
}

/** Resolve `workspace` and require it to sit under an allowed root. */
export function assertAllowedWorkspace(workspace: string, roots: string[]): string {
	const resolved = fs.realpathSync(path.resolve(workspace))
	if (!fs.statSync(resolved).isDirectory()) {
		throw new Error(`workspace is not a directory: ${workspace}`)
	}
	const allowed = roots.some(
		(root) => resolved === root || resolved.startsWith(root + path.sep),
	)
	if (!allowed) {
		throw new Error(
			`workspace ${resolved} is outside the MCP allowlist roots (${roots.join(", ")})`,
		)
	}
	return resolved
}

/** Lexical (deterministic, offline) code search over a workspace. */
export async function codesearchLexicalTool(
	workspace: string, query: string, pathScope?: string,
): Promise<string> {
	return lexicalSearch(workspace, query, pathScope, (rel) =>
		resolveWithinWorkspace(workspace, rel))
}

/** Summary of the persisted codemap for a workspace. */
export function codemapSummaryTool(workspace: string): string {
	const map = loadCodemap(workspace)
	if (!map) {
		return `No codemap found for ${workspace}. Run: headlesscode codemap --workspace ${workspace}`
	}
	const summary = {
		project: map.project,
		generatedAt: map.generatedAt,
		fingerprint: map.fingerprint,
		moduleCount: map.modules.length,
		edgeCount: map.edges.length,
		modules: map.modules.slice(0, MAX_MODULES_LISTED).map((m) => m.path),
		truncated: map.modules.length > MAX_MODULES_LISTED,
	}
	return JSON.stringify(summary, null, 2)
}

/** One module's codemap entry plus its import/call edges. */
export function codemapModuleTool(workspace: string, modulePath: string): string {
	const map = loadCodemap(workspace)
	if (!map) {
		return `No codemap found for ${workspace}. Run: headlesscode codemap --workspace ${workspace}`
	}
	const entry = map.modules.find((m) => m.path === modulePath)
	if (!entry) {
		return `Module not in codemap: ${modulePath} (${map.modules.length} modules mapped)`
	}
	const detail = {
		...entry,
		imports: map.edges.filter((e) => e.from === modulePath),
		importedBy: map.edges.filter((e) => e.to === modulePath),
	}
	return JSON.stringify(detail, null, 2)
}

function memoryStore(memoryDir?: string): LocalMemoryStore {
	return new LocalMemoryStore({ dir: memoryDir ?? DEFAULT_MEMORY_DIR })
}

/** Ranked memory recall for one project (facts + session summaries). */
export async function memoryRecallTool(
	project: string, query: string, limit = 10, memoryDir?: string,
): Promise<string> {
	const recall = await memoryStore(memoryDir).queryRecall(project, query, limit)
	return JSON.stringify(recall, null, 2)
}

/** Stored memory facts for one project, newest last, bounded. */
export async function memoryFactsTool(
	project: string, memoryDir?: string,
): Promise<string> {
	const facts = await memoryStore(memoryDir).listFacts(project)
	return JSON.stringify(facts.slice(-MAX_FACTS_LISTED), null, 2)
}
