/**
 * Regression test for T6-06: child new_task sessions inherit
 * evidenceRequiredCompletion, skillRegistry, and intersected tools.
 */
import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"

import { HeadlessSession } from "../loop.js"
import { selectToolsForMode } from "../prompt.js"
import type {
	ChatMessage,
	ChatTool,
	ChatToolCall,
	LlmClient,
	LlmRequest,
	LlmResponse,
} from "../types.js"
import type { SkillRegistry } from "../../skills/registry.js"
import { runMain } from "../../test-runner.js"

function mkToolCall(name: string, args: unknown, id: string): ChatMessage {
	const call: ChatToolCall = {
		id,
		type: "function",
		function: { name, arguments: JSON.stringify(args) },
	}
	return { role: "assistant", content: null, tool_calls: [call] }
}

function makeRegistry(): SkillRegistry {
	const snap = {
		name: "audit-skill",
		description: "Test skill",
		source: "headlesscode" as const,
		path: "/tmp/audit-skill/SKILL.md",
		digest: "abc",
		instructions: "Test skill instructions.",
	}
	return {
		skills: [snap],
		problems: [],
		get: (name: string) => (name === snap.name ? snap : undefined),
		activate: (name: string) => (name === snap.name ? snap : undefined),
		readReference: () => "",
	}
}

function makeClient(script: ChatMessage[], requests: LlmRequest[]): LlmClient {
	return {
		async createChatCompletion(req: LlmRequest): Promise<LlmResponse> {
			requests.push(req)
			const next = script.shift()
			if (!next) throw new Error("script exhausted")
			return { message: next }
		},
	}
}

function restrictedTools(): ChatTool[] {
	const keep = new Set(["read_file", "new_task", "attempt_completion"])
	return selectToolsForMode("code").filter((t) => keep.has(t.function.name))
}

function buildScript(): ChatMessage[] {
	const subArgs = { mode: "code", message: "sub", todos: null }
	return [
		mkToolCall("new_task", subArgs, "c1"),
		{ role: "assistant", content: "I created fake.txt and npm test passed." },
		mkToolCall("attempt_completion", { result: "Done." }, "c2"),
		mkToolCall("attempt_completion", { result: "Parent done." }, "c3"),
	]
}

function buildRestrictedSession(
	ws: string,
	requests: LlmRequest[],
): HeadlessSession {
	return new HeadlessSession({
		workspaceRoot: ws,
		mode: "code",
		model: "fake-model",
		taskText: "delegate",
		llmClient: makeClient(buildScript(), requests),
		maxIterations: 10,
		checkpoints: false,
		evidenceRequiredCompletion: true,
		skillRegistry: makeRegistry(),
		tools: restrictedTools(),
	})
}

async function testChildInheritsEvidenceSkillsAndTools(): Promise<void> {
	const ws = await fs.mkdtemp(path.join(os.tmpdir(), "hc-nt-fwd-"))
	const requests: LlmRequest[] = []
	try {
		const res = await buildRestrictedSession(ws, requests).run()
		assert.equal(res.status, "success")
		assert.equal(requests.length, 4)
		const childNames = (requests[1].tools ?? []).map((t) => t.function.name)
		assert.ok(!childNames.includes("write_to_file"))
		assert.ok(!childNames.includes("execute_command"))
		assert.ok(childNames.includes("skill"))
	} finally {
		await fs.rm(ws, { recursive: true, force: true })
	}
}

const tests: Array<[string, () => Promise<void>]> = [
	[
		"T6-06: child inherits evidenceRequiredCompletion, skills, tools",
		testChildInheritsEvidenceSkillsAndTools,
	],
]

runMain("new-task-forwarding", tests)
