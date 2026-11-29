/**
 * Browser control plane — launching a top-level session from the dashboard and
 * answering its escalated questions.
 *
 * Two capabilities, both deliberately thin wrappers around what already exists:
 *
 *  1. `launchSession` spawns the SAME CLI invocation `scripts/run-worker.sh`
 *     uses (`npx tsx src/cli.ts --task ... --mode ... --workspace ...`) as a
 *     DETACHED background process — `detached: true` + `unref()` — so the
 *     dashboard HTTP handler returns immediately and the session keeps running
 *     after the server's own process group is long gone. The child inherits
 *     the dashboard process's environment, which is exactly why
 *     `HEADLESSCODE_OPENROUTER_API_KEY` must be exported (e.g. `set -a; source .env`) when
 *     the dashboard itself is started — this endpoint does NOT re-source
 *     `.env` the way the CLI's other entry points do.
 *
 *  2. `answerSessionDecision` writes `.harness.decision-answer` in the
 *     session's workspace root — functionally identical to
 *     `scripts/headlesscode-answer.sh`, but without a subprocess for a
 *     one-line file write. The worker's `ask_followup_question` poll picks it
 *     up, deletes both markers, and resumes (see src/tools/executor.ts).
 *
 * Session id determinism: the launch endpoint generates the session id HERE
 * (a UUID, same generator HeadlessSession uses internally) and passes it to
 * the CLI via `--session-id` (added in src/cli.ts → HeadlessSessionConfig),
 * so the browser can open the session's live event view immediately instead
 * of polling for "whatever session showed up after we launched".
 *
 * The CLI string is split into argv and spawned WITHOUT a shell (spawn's
 * default), so the user's task text never passes through shell quoting —
 * no injection surface for a form-POST endpoint. `detached: true` still puts
 * the child in its own process group, matching the executor.ts idiom.
 *
 * This module is pure fs + child_process — no HTTP, so it's unit-testable
 * without spinning up the dashboard server (see the server.ts wrapper).
 */

import * as fs from "node:fs"
import * as fsp from "node:fs/promises"
import * as path from "node:path"
import { execFileSync, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"

import { recordSessionPid } from "./session-pids.js"

/** Marker basenames, relative to the session's workspace root (src/tools/executor.ts idiom). */
const NEEDS_DECISION_FILENAME = ".harness.needs-decision"
const DECISION_ANSWER_FILENAME = ".harness.decision-answer"
/** Mid-session message injection marker (see src/engine/loop.ts's checkInjectedMessage). */
const INJECT_MESSAGE_FILENAME = ".harness.inject-message"

/** The default mode for a browser-launched top-level session. */
export const DEFAULT_LAUNCH_MODE = "multi-agent-orchestrator-headless"

/** Request body for POST /api/session/start. */
export interface SessionStartRequest {
	/** Workspace/repo root the session runs against. */
	repo?: string
	/** The user's typed prompt. */
	task?: string
	/** Mode slug (default: multi-agent-orchestrator-headless). */
	mode?: string
	/** Optional coding model identifier forwarded to the session CLI. */
	model?: string
	/**
	 * Optional idempotency key (issue #191). When present, a bounded
	 * on-disk map (see `findIdempotentStart` / `recordIdempotentStart`)
	 * replays the stored launch for the same key + same payload without
	 * spawning again, and answers 409 when the same key arrives with a
	 * DIFFERENT payload. Absent = today's behavior (always spawn).
	 */
	idempotencyKey?: string
}

/** Request body for POST /api/session/:id/answer. */
export interface SessionAnswerRequest {
	answer?: string
}

export interface LaunchSessionResult {
	sessionId: string
	pid: number
	workspace: string
	mode: string
}

/** `chown` target for newly-created worktree files, e.g. "1000:1000". Unset = skip. */
export const WORKTREE_OWNER_ENV = "HEADLESSCODE_DASHBOARD_WORKTREE_OWNER"

/**
 * Return a stable, disposable worktree path for `sourceRepo` under
 * `worktreeRoot`, creating it (a fresh branch off the source repo's
 * current HEAD) the first time this pair is seen. Reused on every
 * subsequent call for the same source repo — NOT reset between
 * sessions, so it accumulates history like a real feature branch
 * rather than behaving as a throwaway per-launch sandbox.
 *
 * Container-deployment note: a worktree's `.git` is a
 * `gitdir: <host-absolute-path>` pointer back into the source repo's
 * `.git/worktrees/<name>` — the caller MUST mount `sourceRepo` at its
 * real host-absolute path (not a container-local alias) for that
 * pointer to resolve. `worktreeRoot` has no such constraint.
 *
 * `git worktree add` writes into BOTH the new worktree dir AND the
 * source repo's own `.git` (a new `worktrees/<name>` admin dir, a new
 * `refs/heads/<branch>`) — when this process runs as root (a
 * container's default; running as the host UID instead breaks the
 * image's own baked root-owned paths — see the compose file's
 * comment), those end up root-owned on the host, breaking ordinary
 * host-side git commands on `sourceRepo` afterward. `ownerEnv`
 * (`HEADLESSCODE_DASHBOARD_WORKTREE_OWNER`, e.g. "1000:1000") chowns
 * every path this call touched back to the host user; unset = skip
 * (today's behavior, for a deployment that doesn't need it).
 *
 * `sessionId` (issue #188) optionally scopes the worktree to one
 * session: the path and branch gain a sanitized session suffix, so a
 * caller that wants isolation gets its own disposable copy ALONGSIDE
 * the shared default. Omitted = today's shared path/branch, byte for
 * byte (existing callers and tests are unaffected).
 */
export function ensureWorktree(worktreeRoot: string, sourceRepo: string, sessionId?: string): string {
	const resolvedRepo = path.resolve(sourceRepo)
	const slug = path.basename(resolvedRepo).replace(/[^a-zA-Z0-9._-]+/g, "-") || "repo"
	const hash = createHash("sha1").update(resolvedRepo).digest("hex").slice(0, 8)
	const sessionSuffix = sanitizeSessionScope(sessionId)
	const wtPath = sessionSuffix
		? path.join(worktreeRoot, `${slug}-${hash}-${sessionSuffix}`)
		: path.join(worktreeRoot, `${slug}-${hash}`)
	if (fs.existsSync(path.join(wtPath, ".git"))) {
		return wtPath
	}
	fs.mkdirSync(worktreeRoot, { recursive: true })
	const branchLeaf = `${slug}-${hash}`
	// Sibling (not child) of the shared branch: git cannot hold both
	// `refs/heads/headlesscode-session/<leaf>` (the shared worktree's
	// branch) and `.../<leaf>/s-...` (a ref with that branch as a path
	// prefix) at once, so a nested name fails once the shared worktree
	// exists. A `-s-<suffix>` sibling never collides with it.
	const branch = sessionSuffix
		? `headlesscode-session/${branchLeaf}-s-${sessionSuffix}`
		: `headlesscode-session/${branchLeaf}`
	execFileSync("git", ["-C", resolvedRepo, "worktree", "add", "-b", branch, wtPath], {
		stdio: "ignore",
		timeout: 60_000,
	})
	chownWorktreeArtifacts(wtPath, resolvedRepo)
	return wtPath
}

/**
 * Sanitize an optional session scope into a path/branch-safe suffix, or
 * "" when no scoping was requested. Capped so over-long ids can't push
 * worktree paths past filesystem limits; the full id stays unique enough
 * at this width for per-session disposables.
 */
function sanitizeSessionScope(sessionId: string | undefined): string {
	if (sessionId === undefined) {
		return ""
	}
	const clean = sessionId.trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "")
	return clean.slice(0, 32)
}

/**
 * chown `target` (recursive) to `HEADLESSCODE_DASHBOARD_WORKTREE_OWNER`, if
 * configured. Shared by `ensureWorktree`'s one-time setup chown and the
 * CLI's own post-session chown (see cli.ts, right after `session.run()`
 * returns) — worktree creation isn't the only thing that leaves root-owned
 * files behind when the whole process runs as root: the SESSION ITSELF
 * writes into the worktree throughout the run (file edits, its own
 * .headlesscode/{events,usage,reports}, git's own index as it stages
 * things) — see the doc comment on ensureWorktree for the container-as-
 * root rationale this all follows from. `label` is only used in the
 * non-fatal failure log line.
 */
export function chownPathForHostUser(target: string, label: string): void {
	const owner = process.env[WORKTREE_OWNER_ENV]?.trim()
	if (!owner || !fs.existsSync(target)) {
		return
	}
	try {
		execFileSync("chown", ["-R", owner, target], { stdio: "ignore", timeout: 30_000 })
	} catch (error) {
		process.stderr.write(
			`[worktree] chown ${owner} ${target} failed (non-fatal; ${label} may need manual chown): ` +
				`${error instanceof Error ? error.message : String(error)}\n`,
		)
	}
}

/**
 * `chownPathForHostUser(workspaceRoot, ...)` alone misses one thing: a
 * worktree's own `.git` is a plain-text `gitdir: <path>` pointer into the
 * SOURCE repo's `.git/worktrees/<name>/` admin dir (index, HEAD, etc.),
 * which git keeps updating for the life of the worktree (e.g. its own
 * `index` file changes as the session's `git` commands stage things) —
 * that admin dir lives OUTSIDE workspaceRoot entirely, so it needs its
 * own chown. No-ops (same as chownPathForHostUser) when the owner env
 * isn't configured or `workspaceRoot` isn't actually a worktree (a plain
 * `.git` directory, not a file, when a session runs directly against a
 * real repo instead of ensureWorktree's disposable copy).
 */
export function chownWorktreeWorkspace(workspaceRoot: string): void {
	chownPathForHostUser(workspaceRoot, `session workspace ${workspaceRoot}`)
	const gitPath = path.join(workspaceRoot, ".git")
	let stat: fs.Stats
	try {
		stat = fs.statSync(gitPath)
	} catch {
		return
	}
	if (!stat.isFile()) {
		return
	}
	const contents = fs.readFileSync(gitPath, "utf-8").trim()
	const match = /^gitdir:\s*(.+)$/.exec(contents)
	if (match) {
		chownPathForHostUser(match[1], `git-worktree admin dir for ${workspaceRoot}`)
	}
}

/** chown everything `ensureWorktree`'s `git worktree add` call just created, if configured. */
function chownWorktreeArtifacts(wtPath: string, sourceRepo: string): void {
	const targets = [
		wtPath,
		// The parent .git/worktrees/ dir itself gets created (root-owned)
		// on this repo's FIRST worktree ever — chown the whole thing, not
		// just this call's <name> subdirectory, so an earlier root-owned
		// parent doesn't linger.
		path.join(sourceRepo, ".git", "worktrees"),
		// The branch lives under refs/heads/headlesscode-session/<leaf>,
		// with a matching reflog under logs/ — chown both whole
		// headlesscode-session/ dirs since every worktree this function
		// creates shares them.
		path.join(sourceRepo, ".git", "refs", "heads", "headlesscode-session"),
		path.join(sourceRepo, ".git", "logs", "refs", "heads", "headlesscode-session"),
	]
	for (const target of targets) {
		chownPathForHostUser(target, `host-side git commands on ${sourceRepo}`)
	}
}

/**
 * Validate a session-start body. Returns a human-readable error string when
 * the body is unusable, undefined when it's acceptable.
 */
export function validateSessionStartBody(body: unknown): string | undefined {
	if (body === null || typeof body !== "object" || Array.isArray(body)) {
		return "body must be a JSON object"
	}
	const { task, repo, mode, model, idempotencyKey } = body as Record<string, unknown>
	if (typeof task !== "string" || task.trim() === "") {
		return "missing or empty 'task' — provide the prompt text to run"
	}
	if (repo !== undefined && (typeof repo !== "string" || repo.trim() === "")) {
		return "'repo' must be a non-empty string path"
	}
	if (mode !== undefined && (typeof mode !== "string" || mode.trim() === "")) {
		return "'mode' must be a non-empty string slug"
	}
	if (model !== undefined && !isValidModelIdentifier(model)) {
		return "'model' must be a valid identifier of at most 255 characters"
	}
	if (idempotencyKey !== undefined && (typeof idempotencyKey !== "string" || idempotencyKey.trim() === "")) {
		return "'idempotencyKey' must be a non-empty string"
	}
	return undefined
}

function isValidModelIdentifier(value: unknown): value is string {
	return typeof value === "string" &&
		/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,254}$/.test(value.trim())
}

/**
 * Bounded on-disk idempotency map for POST /api/session/start (issue
 * #191). One JSON array at `<repo>/.headlesscode/
 * session-start-idempotency.json`, capped at IDEMPOTENCY_MAX_ENTRIES
 * (FIFO eviction of the oldest record) so a long-lived dashboard can't
 * grow it without bound. Reads are tolerant — a missing or corrupt file
 * reads as empty and gets rewritten on the next record. Writes are
 * last-writer-wins (cooperative cache, not a transaction log); the
 * /api/session/start handler re-checks under the session lock, so the
 * only loss is a dropped older entry under concurrent writers.
 */
export interface SessionStartIdempotencyEntry {
	key: string
	task: string
	mode: string
	repo: string
	sessionId: string
	pid: number
	workspace: string
	recordedAt: string
}

/** Maximum records kept in the on-disk idempotency map. */
export const IDEMPOTENCY_MAX_ENTRIES = 200

/** Map file location for `repo` (exported for tests). */
export function idempotencyMapPath(repo: string): string {
	return path.join(path.resolve(repo), ".headlesscode", "session-start-idempotency.json")
}

/** Read the stored entries for `repo`; missing/corrupt reads as empty. */
export function readIdempotencyMap(repo: string): SessionStartIdempotencyEntry[] {
	let raw: string
	try {
		raw = fs.readFileSync(idempotencyMapPath(repo), "utf-8")
	} catch {
		return []
	}
	try {
		const parsed: unknown = JSON.parse(raw)
		if (!Array.isArray(parsed)) {
			return []
		}
		return parsed.filter(
			(e): e is SessionStartIdempotencyEntry =>
				typeof e === "object" &&
				e !== null &&
				typeof (e as { key?: unknown }).key === "string" &&
				typeof (e as { sessionId?: unknown }).sessionId === "string",
		)
	} catch {
		return []
	}
}

/** Find the stored launch for `key` under `repo`, if any. */
export function findIdempotentStart(repo: string, key: string): SessionStartIdempotencyEntry | undefined {
	return readIdempotencyMap(repo).find((e) => e.key === key)
}

export interface IdempotentReplay {
	/** The stored launch when key + payload both match (replay, no spawn). */
	entry?: SessionStartIdempotencyEntry
	/** True when the key exists with a DIFFERENT payload (caller: 409). */
	conflict: boolean
}

/**
 * Match `key` + launch payload against the stored map. `mode` must be the
 * RESOLVED mode (default already applied) and `repo` the effective repo
 * string the handler resolved, so `undefined`-mode and default-mode
 * requests compare equal.
 */
export function replayIdempotentStart(
	repo: string,
	key: string,
	task: string,
	mode: string,
): IdempotentReplay {
	const entry = findIdempotentStart(repo, key)
	if (!entry) {
		return { conflict: false }
	}
	const same =
		entry.task === task && entry.mode === mode && path.resolve(entry.repo) === path.resolve(repo)
	if (same) {
		return { entry, conflict: false }
	}
	return { conflict: true }
}

/**
 * Record a launch under `key`, evicting the oldest entries past the cap.
 * Re-recording an existing key replaces it (latest receipt wins).
 */
export function recordIdempotentStart(repo: string, entry: Omit<SessionStartIdempotencyEntry, "recordedAt">): void {
	const file = idempotencyMapPath(repo)
	fs.mkdirSync(path.dirname(file), { recursive: true })
	const kept = readIdempotencyMap(repo).filter((e) => e.key !== entry.key)
	kept.push({ ...entry, recordedAt: new Date().toISOString() })
	const bounded = kept.slice(-IDEMPOTENCY_MAX_ENTRIES)
	fs.writeFileSync(file, JSON.stringify(bounded, null, 2) + "\n", "utf-8")
}

/**
 * Cooperative start lock for POST /api/session/start (issue #189).
 *
 * The lock serializes CONCURRENT starts against the same workspace — the
 * short critical section (idempotency re-check + spawn + record) — so two
 * simultaneous identical requests can't both spawn. It is NOT a session-
 * lifetime lease: the detached child outlives the holder by design, and no
 * dashboard process watches it to release at exit, so holding across the
 * run would wedge every later start behind a live-but-unrelated pid.
 *
 * Protocol: `<workspace>/.headlesscode/session.lock` holds
 * `{ pid, startedAt }`, created atomically (`wx` — losers of a
 * simultaneous create get EEXIST and read the winner). A holder whose pid
 * is no longer alive is stale (a crash between acquire and release) and is
 * reclaimed by overwriting. Set HEADLESSCODE_DASHBOARD_NO_SESSION_LOCK to
 * any value to skip acquisition (read-only deployments that never launch).
 */

/** Lock filename relative to the session's workspace root. */
const SESSION_LOCK_FILENAME = ".headlesscode/session.lock"

/** Env opt-out for read-only deployments (any value disables the lock). */
export const SESSION_LOCK_DISABLE_ENV = "HEADLESSCODE_DASHBOARD_NO_SESSION_LOCK"

/** True when the session-lock opt-out env is set. */
export function sessionLockDisabled(): boolean {
	const v = process.env[SESSION_LOCK_DISABLE_ENV]
	return v !== undefined && v !== ""
}

/** Lock file location for `workspaceRoot` (exported for tests). */
export function sessionLockPath(workspaceRoot: string): string {
	return path.join(path.resolve(workspaceRoot), SESSION_LOCK_FILENAME)
}

/** Parsed lock content, or undefined when absent/unreadable. */
function readSessionLockFile(lockFile: string): { pid: unknown } | undefined {
	let raw: string
	try {
		raw = fs.readFileSync(lockFile, "utf-8")
	} catch {
		return undefined
	}
	try {
		const parsed: unknown = JSON.parse(raw)
		if (typeof parsed === "object" && parsed !== null) {
			return parsed as { pid: unknown }
		}
	} catch {
		// Unparseable = not a lock we can honor; the acquirer reclaims it.
	}
	return undefined
}

/** True when `pid` names a currently-live process. */
function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

export interface SessionLockResult {
	acquired: boolean
	/** The live holder's pid when another process holds the lock. */
	holderPid?: number
}

/**
 * Acquire the start lock for `workspaceRoot`. Returns acquired, or
 * held-with-holderPid when another LIVE process holds it. A lock whose
 * holder pid is dead or unreadable is stale and gets reclaimed.
 */
export function acquireSessionLock(workspaceRoot: string, sessionId?: string): SessionLockResult {
	const lockFile = sessionLockPath(workspaceRoot)
	fs.mkdirSync(path.dirname(lockFile), { recursive: true })
	const content =
		JSON.stringify({
			pid: process.pid,
			startedAt: new Date().toISOString(),
			...(sessionId ? { sessionId } : {}),
		}) + "\n"
	try {
		fs.writeFileSync(lockFile, content, { flag: "wx", encoding: "utf-8" })
		return { acquired: true }
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") {
			throw error
		}
	}
	const existing = readSessionLockFile(lockFile)
	const holderPid = typeof existing?.pid === "number" ? existing.pid : undefined
	if (holderPid !== undefined && isPidAlive(holderPid)) {
		return { acquired: false, holderPid }
	}
	// Stale (dead or unreadable holder) — reclaim by overwriting.
	fs.writeFileSync(lockFile, content, { encoding: "utf-8" })
	return { acquired: true }
}

/**
 * Release the start lock held by THIS process. Never removes another
 * process's lock (returns false when the file holds someone else's pid
 * or is already gone).
 */
export function releaseSessionLock(workspaceRoot: string): boolean {
	const lockFile = sessionLockPath(workspaceRoot)
	const existing = readSessionLockFile(lockFile)
	if (existing?.pid !== process.pid) {
		return false
	}
	try {
		fs.rmSync(lockFile, { force: true })
		return true
	} catch {
		return false
	}
}

/** Split a CLI command string into argv (whitespace-separated, no shell). */
function splitCli(cli: string): string[] {
	return cli.split(/\s+/).filter((part) => part.length > 0)
}

/**
 * Launch a top-level HeadlessSession as a detached background process,
 * mirroring scripts/run-worker.sh's launch semantics (nohup-style, no
 * blocking on the child). Resolves once the child has been spawned — NOT
 * when it finishes, which is the whole point of detached/unref.
 */
export async function launchSession(
	options: {
		/** Repo root the session runs against (the dashboard's --repo, or a body override). */
		workspace: string
		task: string
		mode?: string
		model?: string
		/**
		 * CLI invocation template, e.g. "npx tsx src/cli.ts". Tests point it
		 * at a tiny fake script for fast, deterministic assertions.
		 */
		cli?: string
		/** Directory the CLI runs in (default: process.cwd() — the dashboard's cwd). */
		repoRoot?: string
	},
): Promise<LaunchSessionResult> {
	const sessionId = randomUUID()
	const mode = options.mode?.trim() ? options.mode.trim() : DEFAULT_LAUNCH_MODE
	const model = options.model?.trim()
	if (model && !isValidModelIdentifier(model)) {
		throw new Error("model must be a valid identifier of at most 255 characters")
	}
	const workspace = path.resolve(options.workspace)
	const cli = options.cli ?? "npx tsx src/cli.ts"
	// The dashboard may have been started from a different cwd than this repo;
	// the CLI runs with repoRoot as cwd so `npx tsx` finds src/cli.ts no
	// matter where the dashboard process was launched from.
	const repoRoot = path.resolve(options.repoRoot ?? process.cwd())

	const argv = [
		...splitCli(cli), "--task", options.task, "--mode", mode,
		"--workspace", workspace, "--session-id", sessionId,
		...(model ? ["--model", model] : []),
	]

	// NOTE (control-plane): the child inherits this process's environment —
	// HEADLESSCODE_OPENROUTER_API_KEY and OPENROUTER_BASE_URL (the e2e mock) included. The
	// dashboard is expected to have sourced .env at startup (see cli.ts's
	// dashboard help); this endpoint deliberately does not re-source it.
	const child = spawn(argv[0], argv.slice(1), {
		cwd: repoRoot,
		detached: true,
		stdio: "ignore",
		env: process.env,
	})

	// Detach fully: the child must neither keep the dashboard's event loop
	// alive nor die when the dashboard exits. It becomes its own process
	// group leader (detached: true) and keeps running independently.
	child.unref()

	// Record the detached pid so POST /api/session/:id/stop can find
	// (and group-signal) this session later — including after a
	// dashboard restart, which the detached child survives. Non-fatal
	// on failure: the session is already running, and failing the
	// launch response would orphan it without returning its id.
	if (child.pid) {
		try {
			await recordSessionPid({
				sessionId, pid: child.pid, workspaceRoot: workspace,
				mode,
			})
		} catch (error) {
			process.stderr.write(
				`[session-launch] failed to record pid for session ` +
					`${sessionId} (stop will not find it): ` +
					`${error instanceof Error ? error.message :
						String(error)}\n`,
			)
		}
	}

	return { sessionId, pid: child.pid ?? 0, workspace, mode }
}

/**
 * Answer a blocked session's pending `ask_followup_question` by writing
 * `<workspaceRoot>/.harness.decision-answer` (the marker
 * `ask_followup_question` polls for — see src/tools/executor.ts). Mirrors
 * scripts/headlesscode-answer.sh, in-process (no subprocess for a one-line
 * write; the two implementations must stay in sync).
 */
export async function answerSessionDecision(workspaceRoot: string, answer: string): Promise<void> {
	await fsp.writeFile(path.join(workspaceRoot, DECISION_ANSWER_FILENAME), answer, "utf-8")
}

/**
 * Inject a new user message into a RUNNING session by writing
 * `<workspaceRoot>/.harness.inject-message` (JSON: `{ text, injectedAt }`).
 * The loop's checkInjectedMessage (src/engine/loop.ts) picks it up before its
 * next LLM call, appends `text` as a plain user-role message, and deletes the
 * marker — the model sees it as if the user had just typed it, NOT as a tool
 * result or interruption. Mirrors answerSessionDecision's marker protocol;
 * deliberately a SEPARATE code path from answering an escalated question.
 *
 * Policy: ONE pending message per session — a second injection while the
 * first is still pending OVERWRITES it (overwrite-with-latest, no queue).
 */
export async function injectSessionMessage(workspaceRoot: string, text: string): Promise<void> {
	const marker = JSON.stringify({ text, injectedAt: new Date().toISOString() }) + "\n"
	await fsp.writeFile(path.join(workspaceRoot, INJECT_MESSAGE_FILENAME), marker, "utf-8")
}

/** Marker filenames, exported for tests. */
export const DECISION_MARKERS = {
	needsDecision: NEEDS_DECISION_FILENAME,
	decisionAnswer: DECISION_ANSWER_FILENAME,
} as const
