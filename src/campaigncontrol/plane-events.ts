import * as fs from "node:fs"
import * as path from "node:path"
import { randomUUID } from "node:crypto"
import type { CampaignControlState } from "./store.js"

export const PLANE_EVENTS_FILE = "control-plane-events.jsonl"
const MAX_LINE_BYTES = 16 * 1024

function redact(value: string): string {
	return value
		.replace(/sk-[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
		.replace(/Bearer\s+[A-Za-z0-9._~+/-]{8,}/g, "[REDACTED]")
		.replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "[IP-REDACTED]")
}

function buildLine(action: string, detail: string): string | undefined {
	const event = {
		schemaVersion: 1,
		eventId: randomUUID(),
		agent: "headlesscode",
		host: "campaign-control",
		ts: Date.now() / 1000,
		runId: "",
		kind: "gate",
		summary: redact(`campaign control ${action}: ${detail}`),
		refs: [],
		costMicros: 0,
		redacted: true,
	}
	const line = JSON.stringify(event) + "\n"
	return Buffer.byteLength(line) > MAX_LINE_BYTES ? undefined : line
}

/** Best-effort unified-plane control-change event. Never throws. */
export function emitControlChangeEvent(
	root: string,
	action: "on" | "off" | "budget",
	detail: string,
): void {
	try {
		const line = buildLine(action, detail)
		if (!line) return
		const file = path.join(root, PLANE_EVENTS_FILE)
		fs.appendFileSync(file, line, { mode: 0o600 })
		fs.chmodSync(file, 0o600)
	} catch {
		// Emit-only: control outcomes must never change because of logging.
	}
}

export function emitEnabledChange(
	root: string,
	control: Pick<CampaignControlState, "epoch">,
	enabled: boolean,
): void {
	emitControlChangeEvent(root, enabled ? "on" : "off", `epoch ${control.epoch}`)
}

export function emitBudgetChange(
	root: string,
	control: Pick<CampaignControlState, "epoch" | "budgetLimitMicros">,
): void {
	const { budgetLimitMicros, epoch } = control
	const detail = `limit ${budgetLimitMicros} micros epoch ${epoch}`
	emitControlChangeEvent(root, "budget", detail)
}
