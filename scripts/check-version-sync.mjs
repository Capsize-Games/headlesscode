// Version-sync check (#190): the package.json version is the single source
// of truth for release identity. docker/Dockerfile documents tagging images
// with the exact package.json version plus a floating `latest`, but nothing
// enforced it, so pins drifted silently (1.9.16 vs npm 1.3.0 vs image
// 0.1.0). This script fails when any TRACKED in-repo image/tag reference
// names a version that does not match package.json, unless the reference is
// an explicit historical/example allow-list entry below.
//
// Usage: node scripts/check-version-sync.mjs [--root <dir>]
// Exit 0 when in sync; exit 1 naming the offending file(s). No network:
// published npm/ghcr lag between releases is expected and not checked.
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

function argValue(flag) {
	const i = process.argv.indexOf(flag)
	return i >= 0 ? process.argv[i + 1] : undefined
}

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

const IMAGE_TAG = /(?:headlesscode|ghcr\.io\/capsize-games\/headlesscode):([A-Za-z0-9_][A-Za-z0-9_.-]*)/g
const TAG_VERSION_LIKE = /^v?\d+\.\d+\.\d+/

// Tracked references that intentionally name a different version, each with
// a reason. Tightly scoped (file + the exact pinned text found in that
// file), so a NEW stale pin elsewhere still fails.
const ALLOW_LIST = [
	{
		file: "docker/Dockerfile",
		match: "headlesscode:0.1.0",
		reason: "illustrative build example + version-policy doc, not a pinned release tag",
	},
	{
		file: "scripts/docker-smoke.sh",
		match: 'TAG="${1:-headlesscode:0.1.0}"',
		reason: "smoke-script default local tag; caller may override via argv",
	},
]

// The checker (and its self-test) carry allow-listed pin strings as data,
// so they are never scanned as candidate pins themselves.
const SELF_FILES = new Set(["scripts/check-version-sync.mjs", "scripts/check-version-sync.test.mjs"])

function isAllowed(file, fileText) {
	return ALLOW_LIST.some((entry) => entry.file === file && fileText.includes(entry.match))
}

function listTrackedFiles(root) {
	try {
		const out = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
		return out.split("\0").filter(Boolean)
	} catch {
		return walkFiles(root)
	}
}

function walkFiles(root) {
	const out = []
	const walk = (dir) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			if (entry.name === "node_modules" || entry.name === ".git") continue
			const full = path.join(dir, entry.name)
			if (entry.isDirectory()) walk(full)
			else if (entry.isFile()) out.push(path.relative(root, full))
		}
	}
	walk(root)
	return out
}

function checkTree(root) {
	const pkgRaw = fs.readFileSync(path.join(root, "package.json"), "utf8")
	const pkg = JSON.parse(pkgRaw)
	const version = pkg.version
	if (typeof version !== "string" || !SEMVER.test(version)) {
		return { ok: false, errors: [`package.json version ${JSON.stringify(version)} is not valid semver`] }
	}
	const errors = []
	for (const file of listTrackedFiles(root)) {
		if (file.startsWith(".git/") || file.includes("node_modules")) continue
		if (SELF_FILES.has(file)) continue
		let text
		try {
			text = fs.readFileSync(path.join(root, file), "utf8")
		} catch {
			continue
		}
		if (text.includes("\0")) continue
		for (const match of text.matchAll(IMAGE_TAG)) {
			const tag = match[1]
			if (!TAG_VERSION_LIKE.test(tag)) continue
			const bare = tag.startsWith("v") ? tag.slice(1) : tag
			if (bare === version) continue
			if (isAllowed(file, text)) continue
			errors.push(`${file}: image tag '${match[0]}' does not match package.json version ${version}`)
		}
	}
	return { ok: errors.length === 0, errors, version }
}

function main() {
	const root = path.resolve(repoRoot, argValue("--root") ?? ".")
	const { ok, errors, version } = checkTree(root)
	if (!ok) {
		for (const error of errors) process.stdout.write(`version-sync: ${error}\n`)
		process.exit(1)
	}
	process.stdout.write(`version-sync: ok (package.json ${version})\n`)
}

main()
