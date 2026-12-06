/** Fixed local shim for the Capsize-built HeadlessCode dashboard artifact. */
import { readFileSync } from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

const PACKAGE_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
)
const DEFAULT_UI_DIST = path.join(PACKAGE_ROOT, "dist", "dashboard-ui")
const REPO_MARKER = "__CAPSIZE_REPO_BOOTSTRAP__"
const STYLE_MARKER = '<link rel="stylesheet" href="assets/headlesscode.css">'
const SCRIPT_MARKER = '<script src="assets/headlesscode.js"></script>'

export function resolveUiDistDir(): string {
	const envDir = process.env.HEADLESSCODE_DASHBOARD_UI_DIR?.trim()
	return envDir ? path.resolve(envDir) : DEFAULT_UI_DIST
}

function htmlAttribute(value: string): string {
	return value.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;").replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;").replaceAll("'", "&#39;")
}

/**
 * True when the dashboard UI build artifact is present.
 * Test entries probe this and SKIP when no artifact is built;
 * serving itself still fails loudly.
 */
export function isDashboardArtifactAvailable(): boolean {
	try {
		const uiDist = resolveUiDistDir()
		return (
			readFileSync(path.join(uiDist, "page-template.html"), "utf8").length > 0
		)
	} catch {
		return false
	}
}

function readUiBundle(uiDist: string): {
	template: string
	css: string
	js: string
} {
	const template = readFileSync(path.join(uiDist, "page-template.html"), "utf8")
	const css = readFileSync(
		path.join(uiDist, "assets", "headlesscode.css"),
		"utf8",
	)
	const js = readFileSync(
		path.join(uiDist, "assets", "headlesscode.js"),
		"utf8",
	)
	return { template, css, js }
}

export function renderPage(repo?: string): string {
	const { template, css, js } = readUiBundle(resolveUiDistDir())
	const safeJs = js.replace(/<\/script/gi, "<\\/script")
	if (
		template.split(REPO_MARKER).length !== 2 ||
		!template.includes(STYLE_MARKER) ||
		!template.includes(SCRIPT_MARKER)
	) {
		throw new Error("Capsize HeadlessCode dashboard artifact is invalid")
	}
	return template
		.replace(REPO_MARKER, () => htmlAttribute(repo ?? ""))
		.replace(STYLE_MARKER, () => `<style>${css}</style>`)
		.replace(SCRIPT_MARKER, () => `<script>${safeJs}</script>`)
}
