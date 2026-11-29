import { DEFAULT_PROTECTED_FILES, findMatchingPattern } from "../permissions/protected-files.js"

const HARNESS_CODE_PROTECTIONS = [
	"src/rsi/",
	"scripts/",
	"docker/",
	".dockerignore",
]

const TEST_CODE_PROTECTIONS = [
	"tests/",
	"test/",
	"fixtures/",
	"**/*.test.ts",
	"**/*.spec.ts",
]

const MUTATION_HARD_PROTECTIONS = [
	...HARNESS_CODE_PROTECTIONS,
	...TEST_CODE_PROTECTIONS,
	"package.json", "package-lock.json", ".gitignore",
	".headlesscode/", ".worktrees/", "__rsi_benchmark_verifier__/",
]

export interface MutationProtectionBypass {
	allowHarnessEdits?: boolean
	allowTestEdits?: boolean
}

export function effectiveMutationHardProtections(
	bypass?: MutationProtectionBypass,
): string[] {
	const owned = (list: readonly string[], pattern: string): boolean =>
		(list as string[]).includes(pattern)
	return MUTATION_HARD_PROTECTIONS.filter((pattern) => {
		if (bypass?.allowHarnessEdits && owned(HARNESS_CODE_PROTECTIONS, pattern)) {
			return false
		}
		if (bypass?.allowTestEdits && owned(TEST_CODE_PROTECTIONS, pattern)) {
			return false
		}
		return true
	})
}

export function protectedPathViolations(changedFiles: string[], patterns: string[]): string[] {
	return changedFiles.filter((file) => findMatchingPattern(file, patterns) !== null)
}

export function mutationSnapshotProtectedPathViolations(
	changedFiles: string[],
	configuredPatterns: string[],
	bypass?: MutationProtectionBypass,
): string[] {
	const patterns = [
		...new Set([
			...DEFAULT_PROTECTED_FILES,
			...effectiveMutationHardProtections(bypass),
			...configuredPatterns,
		]),
	]
	return protectedPathViolations(changedFiles, patterns)
}

export function protectedPathReport(changedFiles: string[], patterns: string[]): string {
	const violations = protectedPathViolations(changedFiles, patterns)
	return violations.length === 0 ? "none" : violations.join(", ")
}
