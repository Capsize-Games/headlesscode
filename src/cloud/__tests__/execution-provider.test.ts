/**
 * Unit tests for issue #194 — docker as a third `--execution-provider` value.
 *
 * Covers `src/cloud/provider.ts` (resolveExecutionProviderName +
 * createCloudProvider mapping) and `src/cloud/docker-provider.ts`
 * (dockerPreflight fail-fast probe). No daemon, no network: the probe's
 * `run` seam is injected. Plain assert-based, run via `npm test`.
 */

import assert from "node:assert/strict"

import { dockerPreflight, DockerSessionProvider } from "../docker-provider.js"
import {
	createCloudProvider,
	LocalProcessProvider,
	resolveExecutionProviderName,
} from "../provider.js"
import { runMain } from "../../test-runner.js"

interface MappingCase {
	label: string
	run: () => void
}

async function testResolveExecutionProviderName(): Promise<void> {
	assert.equal(resolveExecutionProviderName("docker"), "docker")
	assert.equal(resolveExecutionProviderName("openshell"), "openshell")
	assert.equal(resolveExecutionProviderName("local"), "local")
	// Historical default: unknown/empty values behave exactly as before.
	assert.equal(resolveExecutionProviderName(undefined), "local")
	assert.equal(resolveExecutionProviderName(""), "local")
	assert.equal(resolveExecutionProviderName("bogus"), "local")
}

function dockerMappingCase(): MappingCase {
	return {
		label: "docker is mapped",
		run: () => {
			const docker = createCloudProvider("docker", {
				docker: {
					run: () => ({ exitCode: 0, output: "" }),
					listContainers: () => [],
				},
			})
			assert.ok(
				docker instanceof DockerSessionProvider,
				"docker is mapped",
			)
			assert.equal(docker.name, "docker")
		},
	}
}

function localMappingCase(): MappingCase {
	return {
		label: "local is kept",
		run: () => {
			const local = createCloudProvider(
				"local",
				{ local: { dryRun: true } },
			)
			assert.ok(
				local instanceof LocalProcessProvider,
				"local is kept",
			)
			assert.equal(local.name, "local")
		},
	}
}

function defaultMappingCase(): MappingCase {
	return {
		label: "defaults map without the environment",
		run: () => {
			const docker = createCloudProvider("docker")
			assert.ok(
				docker instanceof DockerSessionProvider,
				"docker default maps",
			)
			const local = createCloudProvider("local")
			assert.ok(
				local instanceof LocalProcessProvider,
				"local default maps",
			)
		},
	}
}

function openshellMappingCase(): MappingCase {
	return {
		label: "openshell refuses its own path",
		run: () => {
			assert.throws(
				() => createCloudProvider("openshell"),
				/openshell-provider\.ts/,
				"openshell routes to its own path",
			)
		},
	}
}

async function testCreateCloudProviderMapping(): Promise<void> {
	const entries = [
		dockerMappingCase(),
		localMappingCase(),
		defaultMappingCase(),
		openshellMappingCase(),
	]
	for (const entry of entries) entry.run()
}

async function testDockerPreflightHealthy(): Promise<void> {
	const calls: string[] = []
	const issue = dockerPreflight({
		run: (command) => {
			calls.push(command)
			return { exitCode: 0, output: "Server Version: 28.0.0" }
		},
	})
	assert.equal(issue, undefined, "reachable daemon yields no preflight error")
	assert.deepEqual(calls, ["docker info"])
}

async function testDockerPreflightUnreachable(): Promise<void> {
	const issue = dockerPreflight({
		run: () => ({ exitCode: 1, output: "Cannot connect to the Docker daemon" }),
	})
	assert.ok(issue, "unreachable daemon yields a preflight error")
	assert.match(
		issue!,
		/Docker daemon is unreachable/,
		"fail-fast names the daemon",
	)
	assert.match(issue!, /Cannot connect/, "daemon detail is surfaced")

	const empty = dockerPreflight({ run: () => ({ exitCode: 1, output: "" }) })
	assert.ok(empty, "non-zero exit without output still fails")
	assert.match(empty!, /Docker daemon is unreachable/)
}

async function testDockerPreflightLaunchFailure(): Promise<void> {
	const issue = dockerPreflight({
		run: () => {
			throw new Error("spawn docker ENOENT")
		},
	})
	assert.ok(issue, "missing docker binary yields a preflight error")
	assert.match(issue!, /Docker daemon is unreachable/)
	assert.match(issue!, /ENOENT/)
}

const tests: Array<[string, () => Promise<void>]> = [
	["resolveExecutionProviderName maps docker", testResolveExecutionProviderName],
	[
		"createCloudProvider maps docker and local",
		testCreateCloudProviderMapping,
	],
	["dockerPreflight passes on a healthy daemon", testDockerPreflightHealthy],
	[
		"dockerPreflight fails fast when unreachable",
		testDockerPreflightUnreachable,
	],
	[
		"dockerPreflight fails fast without a binary",
		testDockerPreflightLaunchFailure,
	],
]

runMain("execution-provider", tests)
