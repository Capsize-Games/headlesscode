import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as path from "node:path"

import { HARNESS_ROOT } from "./reviewer.js"
export { HARNESS_ROOT } // tests assert gates resolve tools here
import { getCodeIntelCache, type CodeIntel } from "../codeintel/program.js"
import {
	directTestMatch,
	isTestFile,
	reverseDependencyTests,
	selectTestsForChangedFiles,
} from "../tools/test-selection.js"
import { worktreeChangedFiles } from "./verification-gate.js"

export interface GateCommandResult {
	status: number
	output: string
}

export type GateRunner = (
	command: string,
	args: string[],
	cwd: string,
	timeoutMs: number,
) => GateCommandResult

export interface ReviewGateResult {
	ok: boolean
	summary: string
	output: string
}

export interface ReviewGateDeps {
	run?: GateRunner
	loadIntel?: () => CodeIntel
}

const GATE_TIMEOUT_MS = 300_000
const GATE_OUTPUT_CAP = 1500

// Tier 3 tools resolve against HARNESS_ROOT, never the target
// worktree (#200: worktree-relative node_modules paths die with
// MODULE_NOT_FOUND on a dependency-free fixture).
function harnessBin(...segs: string[]): string {
	return path.join(HARNESS_ROOT, ...segs)
}

function defaultGateRunner(
	command: string,
	args: string[],
	cwd: string,
	timeoutMs: number,
): GateCommandResult {
	try {
		const output = execFileSync(command, args, {
			cwd,
			encoding: "utf-8",
			timeout: timeoutMs,
			maxBuffer: 8 * 1024 * 1024,
		})
		return { status: 0, output }
	} catch (error) {
		return execFailure(error)
	}
}

function execStatus(error: object): number {
	if ("status" in error && typeof error.status === "number") {
		return error.status
	}
	return 1
}

function execOutput(error: object): string {
	const out = "stdout" in error ? String(error.stdout ?? "") : ""
	const errOut = "stderr" in error ? String(error.stderr ?? "") : ""
	return `${out}\n${errOut}`.trim() || String(error)
}

function execFailure(error: unknown): GateCommandResult {
	if (typeof error !== "object" || error === null) {
		return { status: 1, output: String(error) }
	}
	const timedOut = "code" in error && error.code === "ETIMEDOUT"
	const output = execOutput(error)
	return {
		status: execStatus(error),
		output: timedOut ? `TIMEOUT: ${output}` : output,
	}
}

function truncateOutput(output: string): string {
	const trimmed = output.trim()
	if (trimmed.length <= GATE_OUTPUT_CAP) return trimmed
	return `${trimmed.slice(-GATE_OUTPUT_CAP)}\n… (truncated, tail kept)`
}

/** Testable inputs: test files plus TS sources in a TS project.
 * JS-only fixtures get checkers only (no tsconfig for tsc, #200). */
function gateTestableFiles(changed: string[], wtPath: string): string[] {
	if (!hasTsConfig(wtPath)) {
		return changed.filter((f) => isTestFile(f))
	}
	return changed.filter((f) => isTestFile(f) || directTestMatch(f) !== undefined)
}

/** True when the target tree is a TS project tsc can typecheck. */
function hasTsConfig(wtPath: string): boolean {
	for (const name of ["tsconfig.json", "jsconfig.json"]) {
		try {
			if (fs.statSync(path.join(wtPath, name)).isFile()) {
				return true
			}
		} catch {
			// Missing — keep looking.
		}
	}
	return false
}

function directCovered(root: string, rel: string): boolean {
	if (isTestFile(rel)) return true
	const direct = directTestMatch(rel)
	if (direct === undefined) return false
	try {
		return fs.statSync(path.join(root, direct)).isFile()
	} catch {
		return false
	}
}

/**
 * Tier 3 of the review verification gates (#137): deterministically run the
 * quality gates for the worktree diff — tsc, the tests selected for the
 * touched files, and both ratchet checkers — BEFORE the LLM review session.
 * Fails closed: red output, timeouts, missing tests for a touched source
 * file, and runner errors all report ok=false so the caller can downgrade
 * (Tier 1 precedent: skip the session, record an automatic finding).
 */
interface GatePlan {
	wtPath: string
	testable: string[]
	tests: string[]
	intel: CodeIntel | undefined
}

interface GateRun {
	ctx: GateContext
	failures: string[]
	outputs: string[]
}

interface GateContext {
	run: GateRunner
	wtPath: string
}

function gatePlan(wtPath: string, deps: ReviewGateDeps): GatePlan {
	const testable = gateTestableFiles(worktreeChangedFiles(wtPath), wtPath)
	const needsIntel = testable.some((f) => !directCovered(wtPath, f))
	const loadIntel = deps.loadIntel ?? (() => getCodeIntelCache(wtPath).get())
	const intel = needsIntel ? loadIntel() : undefined
	const selection = selectTestsForChangedFiles(intel, wtPath, testable)
	return { wtPath, testable, tests: selection.tests, intel }
}

function testCovered(plan: GatePlan, rel: string): boolean {
	if (isTestFile(rel)) return true
	const direct = directTestMatch(rel)
	if (direct !== undefined && plan.tests.includes(direct)) return true
	if (plan.intel === undefined) return false
	const abs = path.resolve(plan.wtPath, rel.split(path.sep).join("/"))
	return reverseDependencyTests(plan.intel, plan.wtPath, abs).length > 0
}

function runGate(
	ctx: GateContext,
	label: string,
	args: string[],
	state: Pick<GateRun, "failures" | "outputs">,
): void {
	let result: GateCommandResult
	try {
		result = ctx.run(process.execPath, args, HARNESS_ROOT, GATE_TIMEOUT_MS)
	} catch (error) {
		result = { status: 1, output: `gate runner threw: ${String(error)}` }
	}
	const head = `### ${label}\nexit=${result.status}`
	state.outputs.push(`${head}\n${truncateOutput(result.output)}`)
	if (result.status !== 0) {
		state.failures.push(`${label} failed (exit ${result.status})`)
	}
}

const TSC_BIN = harnessBin("node_modules", "typescript", "bin", "tsc")
const RUN_TESTS = harnessBin("scripts", "run-tests.mjs")
const CHECK_STANDARDS = harnessBin("scripts", "check-code-standards.mjs")
const TSX_BIN = harnessBin("node_modules", "tsx", "dist", "cli.mjs")
const CHECK_ARCH = harnessBin("scripts", "check-architecture.mjs")

function runTypeAndTests(
	plan: GatePlan,
	ctx: GateContext,
	state: GateRun,
): void {
	if (plan.testable.length === 0) {
		state.outputs.push("tsc/tests skipped: no testable files")
		return
	}
	const tsc = [TSC_BIN, "--noEmit", "-p", HARNESS_ROOT]
	runGate(ctx, "tsc --noEmit", tsc, state)
	for (const test of plan.tests) {
		runGate(ctx, `tests ${test}`, [RUN_TESTS, "--filter", test], state)
	}
}

// Baselined runs: only NEW violations fail (#200).
function runCheckerGates(ctx: GateContext, state: GateRun): void {
	runGate(ctx, "check-standards", [CHECK_STANDARDS], state)
	runGate(ctx, "check-arch", [TSX_BIN, CHECK_ARCH], state)
}

function gateSummary(plan: GatePlan, failures: string[]): string {
	if (failures.length === 0) {
		return `review gates green (${plan.tests.length} test file(s)`
			+ ` for ${plan.testable.length} touched file(s))`
	}
	return failures.join("\n")
}

export function runReviewGates(
	wtPath: string,
	deps: ReviewGateDeps = {},
): ReviewGateResult {
	const ctx = { run: deps.run ?? defaultGateRunner, wtPath }
	const plan = gatePlan(wtPath, deps)
	const failures = plan.testable
		.filter((f) => !testCovered(plan, f))
		.map((f) => `no test covers changed file ${f}`)
	const state: GateRun = { ctx, failures, outputs: [] }
	runTypeAndTests(plan, ctx, state)
	runCheckerGates(ctx, state)
	return {
		ok: failures.length === 0,
		summary: gateSummary(plan, failures),
		output: state.outputs.join("\n\n"),
	}
}
