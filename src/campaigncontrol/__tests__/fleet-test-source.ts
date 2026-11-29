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
		throw new Error(`Required Fleet test bridge is unavailable at ${root}`)
	}
	return root
}
