/**
 * Same-turn `new_task` + `attempt_completion` ordering rule (#195).
 * Rule: the completion is refused as a tool error (bundled completion)
 * while the delegation itself still RUNS — refusing both would silently
 * drop the child while reporting success. Uses the FakeLlmClient DI
 * pattern from loop.test.ts (parent + child share one scripted client).
 * Plain assert script run via `npm test` -> tsx (no framework).
 */

import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"

import { HeadlessSession } from "../loop.js"
import type {
	ChatMessage,
	ChatToolCall,
	LlmClient,
	LlmRequest,
	LlmResponse,
} from "../types.js"
import { runMain } from "../../test-runner.js"

class ScriptedLlmClient implements LlmClient {
	requests: LlmRequest[] = []

	constructor(private readonly script: ChatMessage[]) {}

	async createChatCompletion(request: LlmRequest): Promise<LlmResponse> {
		this.requests.push(request)
		const message = this.script.shift()
		if (!message) {
			throw new Error("ScriptedLlmClient: script exhausted")
		}
		return { message }
	}
}

function toolCall(name: string, args: unknown): ChatMessage {
	const call: ChatToolCall = {
		id: `call_${Math.random().toString(36).slice(2)}`,
		type: "function",
		function: { name, arguments: JSON.stringify(args) },
	}
	return { role: "assistant", content: null, tool_calls: [call] }
}

function multiToolCall(
	calls: Array<{ name: string; args: unknown }>,
): ChatMessage {
	return {
		role: "assistant",
		content: null,
		tool_calls: calls.map((c, i) => ({
			id: `call_multi_${Math.random().toString(36).slice(2)}_${i}`,
			type: "function",
			function: { name: c.name, arguments: JSON.stringify(c.args) },
		})),
	}
}

async function testSameTurnNewTaskAndCompletion(): Promise<void> {
	const ws = await fs.mkdtemp(path.join(os.tmpdir(), "hc-newtask-completion-"))
	try {
		const client = new ScriptedLlmClient([
			multiToolCall([
				{ name: "new_task", args: { mode: "code", message: "go", todos: null } },
				{ name: "attempt_completion", args: { result: "parent early done" } },
			]),
			toolCall("write_to_file", { path: "child.txt", content: "from child" }),
			toolCall("attempt_completion", { result: "child wrote it" }),
			toolCall("attempt_completion", { result: "parent done after child" }),
		])
		const session = new HeadlessSession({
			workspaceRoot: ws,
			mode: "code",
			model: "fake-model",
			taskText: "delegate then finish",
			llmClient: client,
			maxIterations: 10,
			windowSize: 40,
			budget: null,
			checkpoints: false,
		})
		const result = await session.run()
		const status = result.status
		assert.equal(status, "success", `got ${JSON.stringify(result)}`)
		assert.equal(result.result, "parent done after child")
		// The child RAN: its write landed on disk.
		const childText = await fs.readFile(path.join(ws, "child.txt"), "utf-8")
		assert.equal(childText, "from child")
		// The delegation itself succeeded (not "MUST be called alone").
		const assistant = session.state.messages.find(
			(m) =>
				m.role === "assistant" &&
				Array.isArray(m.tool_calls) &&
				m.tool_calls.some((c) => c.function.name === "new_task"),
		)
		assert.ok(assistant, "expected a new_task call in history")
		const found = assistant.tool_calls?.find(
			(c) => c.function.name === "new_task",
		)
		assert.ok(found, "expected a new_task tool call")
		const callId = found.id
		const toolMsg = session.state.messages.find(
			(m) => m.role === "tool" && m.tool_call_id === callId,
		)
		assert.ok(toolMsg, "expected a new_task tool result in history")
		assert.doesNotMatch(toolMsg.content ?? "", /MUST be called alone/)
		assert.equal(toolMsg.content ?? "", "child wrote it")
		// The same-turn completion was refused as a bundled-completion error.
		const refused = session.state.messages.find(
			(m) =>
				m.role === "tool" &&
				m.name === "attempt_completion" &&
				/alongside other tool calls/.test(m.content ?? ""),
		)
		assert.ok(refused, "expected the bundled attempt_completion to be refused")
	} finally {
		await fs.rm(ws, { recursive: true, force: true })
	}
}

const tests: Array<[string, () => Promise<void>]> = [
	["new_task + completion runs child", testSameTurnNewTaskAndCompletion],
]

runMain("", tests)
