import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { upsertCodexLocalConfig } from "../deploy-lib.mjs";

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
		// No agy/codex/pi executables resolvable: detection must come from config directories only.
		PATH: path.dirname(process.execPath),
	};
	delete env.PI_MEMORY_DIR;
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

const mkAgent = (...segs) => fs.mkdirSync(path.join(dirs.home, ...segs), { recursive: true });
const deploy = (...extra) => spawnSync(process.execPath, [script, "--skip-build", ...extra], { env, encoding: "utf8", timeout: 40_000 });

test("no agent present: everything is reported as not detected and nothing is created", () => {
	const res = deploy("--skip-kit");
	assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
	for (const label of ["Antigravity", "Codex", "Pi"]) assert.match(res.stdout, new RegExp(`${label}\\s+not detected`));
	assert.equal(fs.existsSync(dirs.agy), false);
});

test("dry run detects agents, prints the plan, and changes nothing", () => {
	mkAgent(".gemini");
	mkAgent(".pi", "agent");
	const res = deploy("--dry-run");
	assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
	assert.match(res.stdout, /DRY RUN/);
	assert.match(res.stdout, /Antigravity\s+detected/);
	assert.match(res.stdout, /planned: sync/);
	assert.equal(fs.existsSync(dirs.agy), false);
	assert.equal(fs.existsSync(dirs.kit), false);
});

test("Antigravity: syncs contents (no nested dist), renders mcp_config for this machine, then stages the Satellite kit", () => {
	mkAgent(".gemini");
	fs.mkdirSync(path.join(dirs.agy, "dist", "scripts"), { recursive: true });
	fs.writeFileSync(path.join(dirs.agy, "stale.txt"), "old", "utf8");

	const res = deploy();
	assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
	assert.equal(fs.existsSync(path.join(dirs.agy, "dist")), false, "nested dist/ must be gone");
	assert.equal(fs.existsSync(path.join(dirs.agy, "stale.txt")), false, "stale files must be removed");
	assert.ok(fs.existsSync(path.join(dirs.agy, "scripts", "memory-mcp.mjs")));
	const mcp = fs.readFileSync(path.join(dirs.agy, "mcp_config.json"), "utf8");
	assert.equal(mcp.includes("__AGY_PLUGIN_ROOT__"), false);
	assert.ok(mcp.includes(`${dirs.agy.replace(/\\/g, "/")}/scripts/memory-mcp.mjs`));
	assert.match(res.stdout, /session-start OK/);
	assert.ok(fs.existsSync(path.join(dirs.kit, "setup-mac-hosts.mjs")));
	assert.ok(fs.existsSync(path.join(dirs.kit, "MEMORY-BRAIN-GUIDE.md")));
});

test("Pi: syncs index.ts and reports whether Pi shares the memory dir", () => {
	mkAgent(".pi", "agent");
	fs.mkdirSync(dirs.piPkg, { recursive: true });
	fs.writeFileSync(path.join(dirs.piPkg, "index.ts"), "// old", "utf8");

	let res = deploy("--skip-kit");
	assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
	assert.equal(fs.readFileSync(path.join(dirs.piPkg, "index.ts"), "utf8").includes("registerMemoryTools"), true);
	assert.match(res.stdout, /needs-action: index\.ts synced, but Pi's memory dir/);

	env.PI_MEMORY_DIR = dirs.memory;
	res = deploy("--skip-kit");
	assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
	assert.match(res.stdout, /integrated: index\.ts synced; Pi uses the shared memory dir/);
});

test("Pi present without the pi-memory package: tells the user what to run, does not fail", () => {
	mkAgent(".pi", "agent");
	const res = deploy("--skip-kit");
	assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
	assert.match(res.stdout, /pi install npm:pi-memory/);
	assert.match(res.stdout, /DONE \(some manual action needed\)/);
});

test("Codex installer leaves approval to /hooks and requests a fresh session check", () => {
	const home = path.join(dirs.home, ".codex");
	const scripts = path.join(home, "plugins/cache/pi-memory-local/codex-memory/0.1.0/scripts");
	fs.mkdirSync(scripts, { recursive: true });
	fs.writeFileSync(path.join(scripts, "memory-mcp.mjs"), "");
	const state = '[hooks.state."codex-memory@pi-memory-local:hooks/hooks.json:session_start:0:0"]\nenabled = false\ntrusted_hash = "old"\ntrusted_content_hash = "original"';
	fs.writeFileSync(path.join(home, "config.toml"), state + "\n");
	env.CODEX_HOME = home;
	env.CODEX_BIN = "fixture-codex";
	env.PATH = root + path.delimiter + env.PATH;
	env.CALLS = path.join(root, "calls");
	const win = process.platform === "win32";
	fs.writeFileSync(path.join(root, win ? "fixture-codex.cmd" : "fixture-codex"), win
		? '@echo off\r\necho %*>>"%CALLS%"\r\nexit /b 0\r\n'
		: '#!/bin/sh\necho "$*" >> "$CALLS"\n', { mode: 0o755 });
	const res = deploy("--only", "codex", "--skip-kit");
	const calls = fs.readFileSync(env.CALLS, "utf8");
	assert.match(calls, /plugin add codex-memory@pi-memory-local/);
	assert.doesNotMatch(calls, /app-server/);
	assert.equal(res.status, 0, res.stdout + res.stderr);
	assert.ok(fs.readFileSync(path.join(home, "config.toml"), "utf8").includes(state));
	assert.match(res.stdout, /needs-action:.*\/hooks.*fresh session/i);
});

test("--only restricts the agents that are touched", () => {
	mkAgent(".gemini");
	mkAgent(".pi", "agent");
	fs.mkdirSync(dirs.piPkg, { recursive: true });
	fs.writeFileSync(path.join(dirs.piPkg, "index.ts"), "// untouched", "utf8");
	const res = deploy("--skip-kit", "--only", "agy");
	assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
	assert.ok(fs.existsSync(path.join(dirs.agy, "scripts", "memory-mcp.mjs")));
	assert.equal(fs.readFileSync(path.join(dirs.piPkg, "index.ts"), "utf8"), "// untouched");
	assert.match(res.stdout, /Pi\s+skipped by flag/);
	assert.equal(deploy("--only", "nope").status, 1);
});

test("one agent failing does not stop the others, and the exit code reports it", () => {
	mkAgent(".gemini");
	mkAgent(".codex"); // Codex config dir exists but the CLI is not runnable -> Codex fails, Antigravity must still succeed
	const res = deploy("--skip-kit");
	assert.equal(res.status, 1, `${res.stdout}\n${res.stderr}`);
	assert.match(res.stdout, /Codex\s+failed - .*CLI is not runnable/);
	assert.match(res.stdout, /Antigravity\s+integrated/);
	assert.ok(fs.existsSync(path.join(dirs.agy, "scripts", "memory-mcp.mjs")));
});

test("Codex config upsert: adds, is idempotent, replaces a stale server, and keeps other settings", () => {
	const script1 = "/home/u/.codex/plugins/cache/pi-memory-local/codex-memory/0.1.0/scripts/memory-mcp.mjs";

	const fresh = upsertCodexLocalConfig('model = "x"\n\n[features]\njs_repl = false\n', script1);
	assert.equal(fresh.changed, true);
	assert.match(fresh.toml, /model = "x"/);
	assert.match(fresh.toml, /js_repl = false/);
	assert.match(fresh.toml, /hooks = true/);
	assert.match(fresh.toml, /memories = false/);
	assert.equal((fresh.toml.match(/\[mcp_servers\.agent_memory\]/g) || []).length, 1);

	const again = upsertCodexLocalConfig(fresh.toml, script1);
	assert.equal(again.changed, false);
	assert.equal(again.toml, fresh.toml);

	// An unmanaged block that already points at the right script (the pre-existing hand-written form) is left alone.
	const manual = `[features]\nhooks = true\nmemories = false\n\n[mcp_servers.agent_memory]\ncommand = "node"\nargs = ["C:\\\\Users\\\\u\\\\.codex\\\\plugins\\\\cache\\\\pi-memory-local\\\\codex-memory\\\\0.1.0\\\\scripts\\\\memory-mcp.mjs", "--harness", "codex"]\nstartup_timeout_sec = 30\n`;
	const winScript = "C:\\Users\\u\\.codex\\plugins\\cache\\pi-memory-local\\codex-memory\\0.1.0\\scripts\\memory-mcp.mjs";
	assert.equal(upsertCodexLocalConfig(manual, winScript).changed, false);

	const stale = upsertCodexLocalConfig(`${fresh.toml}\n[mcp_servers.other]\ncommand = "x"\n`, "/elsewhere/scripts/memory-mcp.mjs");
	assert.equal(stale.changed, true);
	assert.equal((stale.toml.match(/\[mcp_servers\.agent_memory\]/g) || []).length, 1);
	assert.match(stale.toml, /\/elsewhere\/scripts\/memory-mcp\.mjs/);
	assert.doesNotMatch(stale.toml, new RegExp(script1.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")));
	assert.match(stale.toml, /\[mcp_servers\.other\]/);
});
