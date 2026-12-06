/**
 * Synchronous single-tool execution for the dashboard control plane.
 *
 * Gives callers (e.g. a host app's code-mode agent tools — see the host
 * project's uwuchat server `proxy_tools.py`) the same
 * headlesscode tool set WITHOUT spinning up a full session: build one
 * `ToolExecutor` for a workspace root, run exactly one tool call, return the
 * `ToolResult`. Every guardrail is inherited from the executor — workspace
 * path safety (`resolveWithinWorkspace`), command allow/deny + protected-file
 * permissions (`src/permissions/`), output truncation, timeout→background
 * semantics for `execute_command`.
 *
 * Deliberately STATELESS: each call constructs a fresh executor, so the
 * session-scoped read_file cache, list_files repeat-call guard, and todo list
 * do NOT carry across calls. UwUChat's own conversation history is the cache.
 * Revisit with a session-keyed executor pool if token cost from re-reading
 * files ever becomes material.
 *
 * Background-command semantics: `execute_command`'s timeout leaves the child
 * running in the background (the model gets partial output + "running in the
 * background"). For the proxy we `await` the execute and call
 * `executor.dispose()` in a `finally`, which hard-kills any backgrounded
 * child (see ToolExecutor.dispose / killBackgroundCommands) — the proxy does
 * NOT support long-running background commands; a timed-out call returns
 * partial output and the child is reaped. Callers should pass an explicit
 * `timeout` to bound long commands. The `await` matters: disposing before
 * the execute settles would clear an empty background set while the child is
 * still spawning, orphaning it past the call (issue #186).
 */

import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as path from "node:path"

import { listProjectEntries } from "../project-store.js"
import { createHeadlessExecutor } from "../tools/executor.js"
import type { ToolResult } from "../engine/types.js"

/** Request body for POST /api/tool/execute. */
export interface ToolExecuteRequest {
	/** Workspace root the tool runs against (the registered project's worktree). */
	workspace: string
	/** Tool name, e.g. "execute_command". */
	name: string
	/** Tool args (command/cwd for execute_command, path/content for file tools…). */
	args: Record<string, unknown>
}

/** Response body for POST /api/tool/execute. */
export interface ToolExecuteResult {
	ok: boolean
	isError: boolean
	content: string
}

/** Optional workspace allowlist for `executeTool`. */
export interface ToolExecuteOptions {
	allowedRoots?: string[]
	worktreeRoot?: string
}

/**
 * Run one tool call against `req.workspace` and return the executor result.
 *
 * Validates the request shape first (workspace exists + absolute, name
 * non-empty, args an object). `executor.dispose()` always runs afterwards so
 * a timed-out backgrounded `execute_command` child is hard-killed rather than
 * orphaned.
 */
export async function executeTool(
	req: ToolExecuteRequest,
	options?: ToolExecuteOptions,
): Promise<ToolExecuteResult> {
	const err = validateToolExecuteRequest(req)
	if (err) return { ok: false, isError: true, content: err }
	if (options?.allowedRoots && !isWorkspaceInRoots(req.workspace, options)) {
		const msg = `workspace is not registered or allowed: ${req.workspace}`
		return { ok: false, isError: true, content: msg }
	}
	const executor = createHeadlessExecutor(req.workspace)
	try {
		const r: ToolResult = await executor.execute(req.name, req.args)
		return { ok: !r.isError, isError: r.isError, content: r.content }
	} finally {
		executor.dispose()
	}
}

/** Return a validation error string, or null when `req` is well-formed. */
export function validateToolExecuteRequest(req: ToolExecuteRequest): string | null {
	if (!req || typeof req !== "object") {
		return "invalid request body — expected { workspace, name, args }"
	}
	if (typeof req.workspace !== "string" || req.workspace.trim() === "") {
		return "missing 'workspace' — provide the absolute workspace root the tool should run against"
	}
	if (!pathIsAbsolute(req.workspace)) {
		return `'workspace' must be an absolute path: ${req.workspace}`
	}
	if (!fs.existsSync(req.workspace)) {
		return `'workspace' does not exist: ${req.workspace}`
	}
	if (typeof req.name !== "string" || req.name.trim() === "") {
		return "missing 'name' — provide the tool name to execute"
	}
	if (req.args === null || typeof req.args !== "object" || Array.isArray(req.args)) {
		return "'args' must be an object of tool arguments"
	}
	return null
}

/** `path.isAbsolute` without importing node:path (kept dependency-light). */
function pathIsAbsolute(p: string): boolean {
	if (p.startsWith("/")) {
		return true
	}
	if (/^[A-Za-z]:[\\/]/.test(p)) {
		return true
	}
	return false
}

function canonicalDir(dirPath: string): string | null {
	try {
		const real = fs.realpathSync(dirPath)
		return fs.statSync(real).isDirectory() ? real : null
	} catch {
		return null
	}
}

function gitWorktreeMainRoot(dir: string): string | null {
	try {
		const out = execFileSync(
			"git",
			["-C", dir, "rev-parse", "--show-toplevel", "--git-common-dir"],
			{ encoding: "utf-8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] },
		).trim()
		const lines = out.split("\n").map((l) => l.trim()).filter(Boolean)
		if (lines.length < 2) return null
		if (canonicalDir(lines[0]) !== dir) return null
		const common = path.isAbsolute(lines[1])
			? lines[1]
			: path.resolve(dir, lines[1])
		return canonicalDir(path.dirname(common))
	} catch {
		return null
	}
}

function matchesAllowedRoot(
	candidate: string,
	mainRoot: string | null,
	rootPath: string,
): boolean {
	const rootReal = canonicalDir(rootPath)
	if (!rootReal) return false
	if (candidate === rootReal) return true
	if (path.dirname(candidate) === path.join(rootReal, ".worktrees")) {
		return true
	}
	return mainRoot !== null && mainRoot === rootReal
}

/** Check `workspace` against explicit `allowedRoots` / `worktreeRoot`. */
export function isWorkspaceInRoots(
	workspace: string,
	options: ToolExecuteOptions,
): boolean {
	const candidate = canonicalDir(workspace)
	if (!candidate) return false
	if (options.worktreeRoot) {
		const wt = canonicalDir(options.worktreeRoot)
		if (wt && path.dirname(candidate) === wt) return true
	}
	const roots = options.allowedRoots ?? []
	const mainRoot = gitWorktreeMainRoot(candidate)
	return roots.some((r) => matchesAllowedRoot(candidate, mainRoot, r))
}

/** Check `workspace` against `repo`, `worktreeRoot`, or registered projects. */
export function isDashboardWorkspaceAllowed(
	workspace: string,
	repo?: string,
	worktreeRoot?: string,
): boolean {
	if (
		repo &&
		isWorkspaceInRoots(workspace, { allowedRoots: [repo], worktreeRoot })
	) {
		return true
	}
	if (worktreeRoot && isWorkspaceInRoots(workspace, { worktreeRoot })) {
		return true
	}
	const registered = listProjectEntries()
		.filter((e) => e.registered && e.exists && e.path)
		.map((e) => e.path as string)
	return isWorkspaceInRoots(workspace, { allowedRoots: registered })
}
