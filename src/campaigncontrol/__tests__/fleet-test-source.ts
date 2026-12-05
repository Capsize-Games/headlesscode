import { existsSync } from "node:fs"
import * as path from "node:path"

/**
 * Probe for the staged private Fleet test source. True only when
 * FLEET_SECURITY_WATCH_TEST_ROOT points at a tree carrying the budget
 * bridge — i.e. the CI staging step ran. Entry-point test files check
 * this first and SKIP (exit 0) when it is absent, so a public checkout
 * without the private source still gets a green run instead of a crash.
 */
export function isFleetTestSourceAvailable(): boolean {
	const configured = process.env.FLEET_SECURITY_WATCH_TEST_ROOT
	if (!configured) {
		return false
	}
	const bridge = path.join(
		path.resolve(configured),
		"operations/campaign_budget_bridge.py",
	)
	return existsSync(bridge)
}

/**
 * Shared SKIP decision for Fleet-dependent test entries. Returns true
 * when the caller should skip (absent source, no env var set): node:test
 * entries exit(0), runMain entries return early. Throws naming the bridge
 * when the env var IS set but points nowhere usable, so a
 * misconfiguration fails loudly instead of silently skipping.
 */
export function shouldSkipFleetTest(
	label: string,
	candidate?: string,
): boolean {
	const root = candidate ?? process.env.FLEET_SECURITY_WATCH_TEST_ROOT
	const present =
		root !== undefined &&
		existsSync(
			path.join(path.resolve(root), "operations/campaign_budget_bridge.py"),
		)
	if (present) {
		return false
	}
	if (process.env.FLEET_SECURITY_WATCH_TEST_ROOT) {
		requiredFleetTestRoot()
	}
	console.log(`SKIP ${label}: Fleet source not staged`)
	return true
}

export function requiredFleetTestRoot(): string {
	const configured = process.env.FLEET_SECURITY_WATCH_TEST_ROOT
	if (!configured) {
		throw new Error(
			"Required Fleet test source is missing; run the CI source staging step",
		)
	}
	const root = path.resolve(configured)
	const bridge = path.join(root, "operations/campaign_budget_bridge.py")
	if (!existsSync(bridge)) {
		throw new Error(`Required Fleet test bridge is unavailable at ${bridge}`)
	}
	return root
}
