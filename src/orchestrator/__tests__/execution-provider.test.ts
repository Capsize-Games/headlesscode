/**
 * Unit tests for issue #194 — `--execution-provider docker` in
 * `src/orchestrator/cli.ts`. Parsing only (no spawns, no daemon):
 * docker is accepted, unknown values are rejected, the contained
 * profile rejects an explicit docker exactly like an explicit local,
 * and the default still resolves from the env.
 * Plain assert-based, run via `npm test`.
 */

import assert from "node:assert/strict"

import { buildSpawnEnv, parseOrchestrateArgs } from "../cli.js"
import { runMain } from "../../test-runner.js"

function orchestrateArgs(extra: string[]): string[] {
	return ["--repo", "/tmp/x", "--issue", "1", ...extra]
}

async function testDockerProviderAccepted(): Promise<void> {
	const { options, error } = parseOrchestrateArgs(
		orchestrateArgs(["--execution-provider", "docker"]),
	)
	assert.equal(error, undefined)
	assert.equal(options.executionProvider, "docker")
}

async function testDockerProviderInlineFormAccepted(): Promise<void> {
	const { options, error } = parseOrchestrateArgs(
		orchestrateArgs(["--execution-provider=docker"]),
	)
	assert.equal(error, undefined)
	assert.equal(options.executionProvider, "docker")
}

async function testUnknownProviderRejected(): Promise<void> {
	const { error } = parseOrchestrateArgs(
		orchestrateArgs(["--execution-provider", "k8s"]),
	)
	assert.equal(error, "--execution-provider must be local, openshell, or docker")
}

async function testLocalAndOpenshellBehaviorIdentical(): Promise<void> {
	const local = parseOrchestrateArgs(
		orchestrateArgs(["--execution-provider", "local"]),
	)
	assert.equal(local.error, undefined)
	assert.equal(local.options.executionProvider, "local")

	const openshell = parseOrchestrateArgs(
		orchestrateArgs(["--execution-provider", "openshell"]),
	)
	assert.equal(openshell.error, undefined)
	assert.equal(openshell.options.executionProvider, "openshell")
}

async function testContainedRejectsExplicitDocker(): Promise<void> {
	const { error } = parseOrchestrateArgs(
		orchestrateArgs([
			"--security-profile",
			"contained",
			"--execution-provider",
			"docker",
		]),
	)
	assert.equal(
		error,
		"contained security profile cannot use the docker execution provider",
	)
}

async function testContainedLocalMessageUnchanged(): Promise<void> {
	const { error } = parseOrchestrateArgs(
		orchestrateArgs([
			"--security-profile",
			"contained",
			"--execution-provider",
			"local",
		]),
	)
	assert.equal(
		error,
		"contained security profile cannot use the local execution provider",
	)
}

async function testDefaultResolvesFromEnv(): Promise<void> {
	const previous = process.env.HEADLESSCODE_EXECUTION_PROVIDER
	try {
		process.env.HEADLESSCODE_EXECUTION_PROVIDER = "docker"
		const { options, error } = parseOrchestrateArgs(
			orchestrateArgs([]),
		)
		assert.equal(error, undefined)
		assert.equal(options.executionProvider, "docker")

		// Explicit flags still beat the env.
		const explicit = parseOrchestrateArgs(
			orchestrateArgs(["--execution-provider", "local"]),
		)
		assert.equal(explicit.options.executionProvider, "local")
	} finally {
		if (previous === undefined) {
			delete process.env.HEADLESSCODE_EXECUTION_PROVIDER
		} else {
			process.env.HEADLESSCODE_EXECUTION_PROVIDER = previous
		}
	}
}

async function testSpawnEnvCarriesDockerProvider(): Promise<void> {
	const { env } = buildSpawnEnv({
		repo: "/tmp/x",
		mode: "code",
		executionProvider: "docker",
	})
	assert.equal(env.HEADLESSCODE_EXECUTION_PROVIDER, "docker")
}

const tests: Array<[string, () => Promise<void>]> = [
	["docker flag is accepted", testDockerProviderAccepted],
	["docker inline flag form works", testDockerProviderInlineFormAccepted],
	["unknown provider values are rejected", testUnknownProviderRejected],
	[
		"local/openshell parsing is unchanged",
		testLocalAndOpenshellBehaviorIdentical,
	],
	[
		"contained profile rejects explicit docker",
		testContainedRejectsExplicitDocker,
	],
	[
		"contained local error message is unchanged",
		testContainedLocalMessageUnchanged,
	],
	["default resolves from the env", testDefaultResolvesFromEnv],
	[
		"buildSpawnEnv carries the docker provider",
		testSpawnEnvCarriesDockerProvider,
	],
]

runMain("orchestrate-execution-provider", tests)
