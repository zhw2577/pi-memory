import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../deploy-brain.mjs", import.meta.url));
let root;
let env;
let dirs;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-brain-test-"));
	dirs = {
		home: path.join(root, "home"),
		agy: path.join(root, "agy-plugin"),
		piPkg: path.join(root, "pi-pkg"),
		kit: path.join(root, "kit"),
		memory: path.join(root, "memory"),
	};
	fs.mkdirSync(dirs.home, { recursive: true });
	fs.mkdirSync(dirs.piPkg, { recursive: true });
	fs.mkdirSync(dirs.memory, { recursive: true });
	fs.writeFileSync(path.join(dirs.memory, "MEMORY.md"), "# Deploy fixture\n", "utf8");
	env = {
		...process.env,
		HOME: dirs.home,
		USERPROFILE: dirs.home,
		AGY_PLUGIN_DIR: dirs.agy,
		PI_MEMORY_INDEX_DEST: path.join(dirs.piPkg, "index.ts"),
		AGENT_MEMORY_SATELLITE_STAGE: dirs.kit,
		AGENT_MEMORY_DIR: dirs.memory,
		PI_MEMORY_QMD_UPDATE: "off",
		PATH: path.dirname(process.execPath),
	};
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

test("dry run prints the plan and changes nothing", () => {
	const res = spawnSync(process.execPath, [script, "--dry-run", "--skip-build"], { env, encoding: "utf8", timeout: 20_000 });
	assert.equal(res.status, 0, res.stderr);
	assert.match(res.stdout, /DRY RUN/);
	assert.match(res.stdout, /would sync/);
	assert.equal(fs.existsSync(dirs.agy), false);
	assert.equal(fs.existsSync(dirs.kit), false);
});

test("deploy syncs contents (no nested dist), renders mcp_config for this machine, copies Pi index and stages the Satellite kit", () => {
	// Simulate the earlier bug: plugin dir already exists with a stale file and a nested dist/ copy.
	fs.mkdirSync(path.join(dirs.agy, "dist", "scripts"), { recursive: true });
	fs.writeFileSync(path.join(dirs.agy, "stale.txt"), "old", "utf8");
	fs.writeFileSync(path.join(dirs.piPkg, "index.ts"), "// old", "utf8");

	const res = spawnSync(process.execPath, [script, "--skip-build", "--skip-codex"], { env, encoding: "utf8", timeout: 30_000 });
	assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);

	assert.equal(fs.existsSync(path.join(dirs.agy, "dist")), false, "nested dist/ must be gone");
	assert.equal(fs.existsSync(path.join(dirs.agy, "stale.txt")), false, "stale files must be removed");
	assert.ok(fs.existsSync(path.join(dirs.agy, "scripts", "memory-mcp.mjs")));

	const mcp = fs.readFileSync(path.join(dirs.agy, "mcp_config.json"), "utf8");
	assert.equal(mcp.includes("__AGY_PLUGIN_ROOT__"), false);
	assert.ok(mcp.includes(`${dirs.agy.replace(/\\/g, "/")}/scripts/memory-mcp.mjs`));

	assert.equal(fs.readFileSync(path.join(dirs.piPkg, "index.ts"), "utf8").includes("registerMemoryTools"), true);
	assert.ok(fs.existsSync(path.join(dirs.kit, "setup-mac-hosts.mjs")));
	assert.ok(fs.existsSync(path.join(dirs.kit, "MEMORY-BRAIN-GUIDE.md")));
	assert.match(res.stdout, /session-start OK/);
});

test("Pi step is skipped quietly when no Pi package is installed", () => {
	fs.rmSync(dirs.piPkg, { recursive: true, force: true });
	const res = spawnSync(process.execPath, [script, "--skip-build", "--skip-codex", "--skip-kit"], { env, encoding: "utf8", timeout: 30_000 });
	assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
	assert.match(res.stdout, /Pi package not installed here/);
});
