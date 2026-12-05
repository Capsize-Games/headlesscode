// Self-test for scripts/check-version-sync.mjs (#190): builds fixture trees
// with a copied package.json + scripts/check-version-sync.mjs layout, and
// asserts happy/sad/bad behavior. Exit 1 on mismatch. Pure node, no network.
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

function fail(message) {
	console.error(`FAIL version-sync-selftest: ${message}`)
	process.exit(1)
}

function run(root, extraArgs = []) {
	try {
		const out = execFileSync("node", ["scripts/check-version-sync.mjs", "--root", root, ...extraArgs], {
			cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
		})
		return { status: 0, out }
	} catch (error) {
		return { status: error.status ?? 1, out: `${error.stdout ?? ""}${error.stderr ?? ""}` }
	}
}

function fixtureTree(files) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headlesscode-version-sync-"))
	fs.mkdirSync(path.join(dir, "scripts"), { recursive: true })
	fs.copyFileSync(
		path.join(repoRoot, "scripts", "check-version-sync.mjs"),
		path.join(dir, "scripts", "check-version-sync.mjs"),
	)
	for (const [name, content] of Object.entries(files)) {
		const full = path.join(dir, name)
		fs.mkdirSync(path.dirname(full), { recursive: true })
		fs.writeFileSync(full, content)
	}
	return dir
}

// Happy: current tree passes.
const happy = run(repoRoot)
if (happy.status !== 0) fail(`current tree failed:\n${happy.out}`)

// Sad: fixture with a mismatched pin and no allow-list entry fails naming the file.
const sadDir = fixtureTree({
	"package.json": JSON.stringify({ version: "9.9.9" }),
	"deploy/compose.yml": "image: ghcr.io/capsize-games/headlesscode:1.2.3\n",
	"docker/Dockerfile": "# -t headlesscode:0.1.0\n",
})
try {
	const sad = run(sadDir)
	if (sad.status !== 1) fail(`mismatched-pin fixture exited ${sad.status}, want 1`)
	if (!sad.out.includes("deploy/compose.yml")) fail(`mismatch did not name the file:\n${sad.out}`)
} finally {
	fs.rmSync(sadDir, { recursive: true, force: true })
}

// Sad (bump simulation): the same fixture passes when the pin matches.
const bumpDir = fixtureTree({
	"package.json": JSON.stringify({ version: "1.2.3" }),
	"deploy/compose.yml": "image: ghcr.io/capsize-games/headlesscode:1.2.3\n",
})
try {
	const bumped = run(bumpDir)
	if (bumped.status !== 0) fail(`matching-pin fixture failed:\n${bumped.out}`)
} finally {
	fs.rmSync(bumpDir, { recursive: true, force: true })
}

// Bad: malformed semver fails with a clear message, not a stack.
const badDir = fixtureTree({ "package.json": JSON.stringify({ version: "1.9" }) })
try {
	const bad = run(badDir)
	if (bad.status !== 1) fail(`malformed-semver fixture exited ${bad.status}, want 1`)
	if (!bad.out.includes("not valid semver")) fail(`malformed semver lacked a clear message:\n${bad.out}`)
	if (bad.out.includes("at ") && bad.out.includes("node:internal")) fail(`malformed semver leaked a stack:\n${bad.out}`)
} finally {
	fs.rmSync(badDir, { recursive: true, force: true })
}

console.log("  ok   version-sync-selftest: current tree passes, mismatch fails naming the file, malformed semver is clean")
