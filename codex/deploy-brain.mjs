#!/usr/bin/env node
/**
 * Memory Brain integration: detect which agents exist on THIS machine and install/upgrade pi-memory for each.
 *
 *   npm run deploy:brain                    # build, detect agents, integrate every agent found
 *   npm run deploy:brain -- --dry-run       # detect + print the plan, change nothing
 *   npm run deploy:brain -- --only codex,pi # restrict to some agents (still must be detected, add --force to override)
 *   npm run deploy:brain -- --skip-build --skip-kit --skip-codex
 *
 * Agents (add a new one by appending to AGENTS):
 *   agy    Antigravity  sync agy/dist contents into the plugin dir; render mcp_config.json for this machine
 *   codex  Codex        reinstall plugin THROUGH Codex, point [mcp_servers.agent_memory] at it, re-trust our own hook
 *   pi     Pi           sync index.ts into the installed pi-memory package; check Pi uses the shared memory dir
 * Common steps: build, and staging the Satellite kit for SSH pull.
 *
 * Machine-local overrides live in the gitignored `.env` (see .env.example); nothing personal is hard-coded here.
 */
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseOnlyList, upsertCodexLocalConfig } from "./deploy-lib.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const flags = new Set(argv);
const dryRun = flags.has("--dry-run");
const force = flags.has("--force");
const only = parseOnlyList(argv);
if (flags.has("--help") || flags.has("-h")) {
	console.log(
		"Usage: node codex/deploy-brain.mjs [--dry-run] [--only agy,codex,pi] [--force] [--skip-build] [--skip-kit] [--skip-agy] [--skip-codex] [--skip-pi]",
	);
	process.exit(0);
}

function loadDotEnv(envPath) {
	if (!fs.existsSync(envPath)) return;
	for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
		const t = line.trim();
		if (!t || t.startsWith("#")) continue;
		const clean = t.startsWith("export ") ? t.slice(7).trim() : t;
		const eq = clean.indexOf("=");
		if (eq <= 0) continue;
		const key = clean.slice(0, eq).trim();
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || process.env[key] !== undefined) continue;
		let val = clean.slice(eq + 1).trim();
		if (val.length >= 2 && ((val[0] === '"' && val.at(-1) === '"') || (val[0] === "'" && val.at(-1) === "'"))) {
			val = val.slice(1, -1);
		}
		process.env[key] = val;
	}
}
loadDotEnv(path.join(repoRoot, ".env"));

const HOME = process.env.HOME || process.env.USERPROFILE || os.homedir();
const agyDest = path.resolve(process.env.AGY_PLUGIN_DIR || path.join(HOME, ".gemini", "config", "plugins", "agent-memory"));
const codexHome = path.resolve(process.env.CODEX_HOME || path.join(HOME, ".codex"));
const piAgentDir = path.resolve(path.join(HOME, ".pi", "agent"));
const piIndexDest = path.resolve(process.env.PI_MEMORY_INDEX_DEST || path.join(piAgentDir, "npm", "node_modules", "pi-memory", "index.ts"));
const kitStage = path.resolve(
	process.env.AGENT_MEMORY_SATELLITE_STAGE ||
		(process.platform === "win32"
			? path.join(process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local"), "codex-memory", "mac-ssh-client")
			: path.join(HOME, ".local", "share", "codex-memory", "mac-ssh-client")),
);
const brainMemoryDir = path.resolve(process.env.AGENT_MEMORY_DIR || process.env.CODEX_MEMORY_DIR || path.join(HOME, ".agent-memory"));
const bins = { agy: process.env.AGY_BIN || "agy", codex: process.env.CODEX_BIN || "codex", pi: process.env.PI_BIN || "pi" };
const PLUGIN_ID = "codex-memory@pi-memory-local";

const log = (msg) => console.log(msg);
function run(cmd, cmdArgs, opts = {}) {
	return spawnSync(cmd, cmdArgs, { encoding: "utf8", shell: process.platform === "win32", ...opts });
}
function binaryWorks(cmd) {
	const r = run(cmd, ["--version"], { timeout: 15_000 });
	return !r.error && r.status === 0;
}
function detect({ bin, dir }) {
	if (binaryWorks(bin)) return { found: true, via: `${bin} on PATH` };
	if (dir && fs.existsSync(dir)) return { found: true, via: `${dir} exists` };
	return { found: false, via: "not found" };
}

/** Replace the CONTENTS of dest with the CONTENTS of src (dest itself may be locked as someone's cwd). */
function syncDirContents(src, dest) {
	fs.mkdirSync(dest, { recursive: true });
	for (const entry of fs.readdirSync(dest)) {
		try {
			fs.rmSync(path.join(dest, entry), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		} catch (err) {
			log(`   ! could not remove ${entry} (${err.code}); it will be overwritten in place`);
		}
	}
	for (const entry of fs.readdirSync(src)) {
		fs.cpSync(path.join(src, entry), path.join(dest, entry), { recursive: true, force: true });
	}
}

function requireBuilt(dir) {
	if (!fs.existsSync(path.join(dir, "scripts", "memory-mcp.mjs"))) throw new Error(`${dir} is not built; run without --skip-build`);
}

async function codexSession() {
	const server = spawn(bins.codex, ["app-server", "--stdio", "--enable", "hooks"], {
		stdio: ["pipe", "pipe", "pipe"],
		shell: process.platform === "win32",
	});
	const pending = new Map();
	let id = 0;
	createInterface({ input: server.stdout }).on("line", (line) => {
		try {
			const msg = JSON.parse(line);
			pending.get(msg.id)?.(msg);
		} catch {}
	});
	const rpc = (method, params) =>
		new Promise((resolve, reject) => {
			const key = ++id;
			const timer = setTimeout(() => reject(new Error(`timeout: ${method}`)), 20_000);
			pending.set(key, (msg) => {
				clearTimeout(timer);
				pending.delete(key);
				msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
			});
			server.stdin.write(`${JSON.stringify({ id: key, method, params })}\n`);
		});
	const listOurs = async () => {
		const thread = (await rpc("thread/start", { cwd: HOME, ephemeral: true })).thread;
		const listed = await rpc("hooks/list", { threadId: thread.id });
		return (listed.data || []).flatMap((e) => e.hooks || []).filter((h) => h.pluginId === PLUGIN_ID);
	};
	try {
		await rpc("initialize", { clientInfo: { name: "deploy-brain", version: "1" }, capabilities: { experimentalApi: true } });
		server.stdin.write('{"method":"initialized"}\n');
		return { rpc, listOurs, close: () => server.kill() };
	} catch (err) {
		server.kill();
		throw err;
	}
}

async function retrustOwnHook() {
	const session = await codexSession();
	try {
		const ours = await session.listOurs();
		if (ours.length !== 1) throw new Error(`expected exactly 1 ${PLUGIN_ID} hook, found ${ours.length}; not touching trust`);
		const hook = ours[0];
		// "replace" drops the stale trusted_content_hash recorded for the previous plugin contents.
		await session.rpc("config/value/write", {
			keyPath: `hooks.state."${hook.key}"`,
			value: { enabled: true, trusted_hash: hook.currentHash },
			mergeStrategy: "replace",
		});
		return (await session.listOurs())[0]?.trustStatus;
	} finally {
		session.close();
	}
}

const AGENTS = [
	{
		id: "agy",
		label: "Antigravity",
		detect: () => detect({ bin: bins.agy, dir: path.join(HOME, ".gemini") }),
		async integrate() {
			const src = path.join(repoRoot, "agy", "dist");
			requireBuilt(src);
			if (dryRun) return { status: "planned", note: `sync ${src}/* -> ${agyDest}` };
			syncDirContents(src, agyDest);
			const template = fs.readFileSync(path.join(repoRoot, "agy", "mcp_config.json"), "utf8");
			fs.writeFileSync(path.join(agyDest, "mcp_config.json"), template.replace(/__AGY_PLUGIN_ROOT__/g, agyDest.replace(/\\/g, "/")), "utf8");
			if (fs.existsSync(path.join(agyDest, "dist"))) throw new Error("nested dist/ detected in plugin dir");
			const mcp = fs.readFileSync(path.join(agyDest, "mcp_config.json"), "utf8");
			if (mcp.includes("__AGY_PLUGIN_ROOT__")) throw new Error("mcp_config.json still has the placeholder");
			const live = run(process.execPath, [path.join(agyDest, "scripts", "session-start.mjs"), "--format", "pi", "--remote"], { shell: false });
			const parsed = JSON.parse((live.stdout || "").trim() || "{}");
			if (live.status !== 0 || !parsed.ok) throw new Error(`live session-start check failed: ${(live.stderr || "").trim()}`);
			const listed = run(bins.agy, ["plugin", "list"]);
			const enabled = listed.status === 0 ? (/agent-memory \(enabled/.test(listed.stdout) ? "agent-memory enabled" : "agent-memory NOT reported enabled") : "agy CLI not runnable, enable state unchecked";
			return { status: "integrated", note: `session-start OK (${String(parsed.context || "").length} chars); ${enabled}` };
		},
	},
	{
		id: "codex",
		label: "Codex",
		detect: () => detect({ bin: bins.codex, dir: codexHome }),
		async integrate() {
			requireBuilt(path.join(repoRoot, "codex", "dist"));
			const cacheScript = path.join(codexHome, "plugins", "cache", "pi-memory-local", "codex-memory", "0.1.0", "scripts", "memory-mcp.mjs");
			if (dryRun) return { status: "planned", note: `plugin add ${PLUGIN_ID}; point [mcp_servers.agent_memory] at ${cacheScript}; re-trust own SessionStart hook` };
			if (!binaryWorks(bins.codex)) throw new Error(`'${bins.codex}' CLI is not runnable; install Codex CLI or set CODEX_BIN`);
			const cfg = path.join(codexHome, "config.toml");
			if (fs.existsSync(cfg)) {
				const bak = `${cfg}.before-deploy-${new Date().toISOString().replace(/[:.]/g, "-")}.bak`;
				fs.copyFileSync(cfg, bak);
				log(`   backed up config.toml -> ${bak}`);
				// keep only the 5 most recent deploy backups
				const olds = fs.readdirSync(codexHome).filter((f) => f.startsWith("config.toml.before-deploy-") && f.endsWith(".bak")).sort();
				for (const f of olds.slice(0, Math.max(0, olds.length - 5))) fs.rmSync(path.join(codexHome, f), { force: true });
			}
			let add = run(bins.codex, ["plugin", "add", PLUGIN_ID, "--json"]);
			if (add.status !== 0) {
				log("   plugin add failed; registering the local marketplace once and retrying");
				const mk = run(bins.codex, ["plugin", "marketplace", "add", repoRoot, "--json"]);
				if (mk.status !== 0) throw new Error(`codex plugin marketplace add failed: ${(mk.stderr || mk.stdout || "").trim()}`);
				add = run(bins.codex, ["plugin", "add", PLUGIN_ID, "--json"]);
			}
			if (add.status !== 0) throw new Error(`codex plugin add failed: ${(add.stderr || add.stdout || "").trim()}`);
			if (!fs.existsSync(cacheScript)) throw new Error(`plugin cache missing after install: ${cacheScript}`);
			const current = fs.existsSync(cfg) ? fs.readFileSync(cfg, "utf8") : "";
			const upsert = upsertCodexLocalConfig(current, cacheScript);
			if (upsert.changed) {
				fs.mkdirSync(codexHome, { recursive: true });
				fs.writeFileSync(cfg, upsert.toml, "utf8");
				log("   config.toml: [mcp_servers.agent_memory] / [features] updated");
			}
			const trust = await retrustOwnHook();
			if (trust !== "trusted") throw new Error(`hook trustStatus is '${trust}', expected 'trusted'`);
			return { status: "integrated", note: `plugin reinstalled via Codex, MCP ${upsert.changed ? "updated" : "already correct"}, hook trusted` };
		},
	},
	{
		id: "pi",
		label: "Pi",
		detect: () => detect({ bin: bins.pi, dir: piAgentDir }),
		async integrate() {
			const pkgDir = path.dirname(piIndexDest);
			if (!fs.existsSync(pkgDir)) {
				return { status: "needs-action", note: `Pi is present but the pi-memory package is not installed (${pkgDir}). Run 'pi install npm:pi-memory', then re-run this script.` };
			}
			if (dryRun) return { status: "planned", note: `copy index.ts -> ${piIndexDest}; check Pi memory dir` };
			fs.copyFileSync(path.join(repoRoot, "index.ts"), piIndexDest);
			const piDir = path.resolve(process.env.PI_MEMORY_DIR || path.join(piAgentDir, "memory"));
			const real = (p) => {
				try {
					return fs.realpathSync(p).toLowerCase();
				} catch {
					return null;
				}
			};
			const a = real(piDir);
			const b = real(brainMemoryDir);
			if (a && b && a === b) return { status: "integrated", note: "index.ts synced; Pi uses the shared memory dir" };
			return {
				status: "needs-action",
				note: `index.ts synced, but Pi's memory dir (${piDir}) is not the shared one (${brainMemoryDir}). Set PI_MEMORY_DIR to the shared dir (or link ${piDir} to it) so Pi shares the same files.`,
			};
		},
	},
];

async function main() {
	log(`pi-memory Memory Brain deploy${dryRun ? " (DRY RUN)" : ""}`);
	log(`   repo            ${repoRoot}`);
	log(`   shared memory   ${brainMemoryDir}`);
	log(`   satellite kit   ${kitStage}`);

	log("\n== agent detection");
	const plan = AGENTS.map((a) => {
		const skipped = flags.has(`--skip-${a.id}`) || (only && !only.includes(a.id));
		const d = a.detect();
		const run_ = !skipped && (d.found || force);
		return { agent: a, detected: d, skipped, run: run_ };
	});
	for (const p of plan) {
		const state = p.skipped ? "skipped by flag" : p.detected.found ? `detected (${p.detected.via})` : force ? "not detected, forced" : "not detected";
		log(`   ${p.agent.label.padEnd(12)} ${state}`);
	}
	if (only) {
		const unknown = only.filter((id) => !AGENTS.some((a) => a.id === id));
		if (unknown.length) throw new Error(`unknown agent(s) in --only: ${unknown.join(", ")} (known: ${AGENTS.map((a) => a.id).join(", ")})`);
	}

	const outcome = [];
	const toRun = plan.filter((p) => p.run);
	const needsBuild = !flags.has("--skip-build") && (toRun.length > 0 || !flags.has("--skip-kit"));
	if (needsBuild) {
		log("\n== build (npm run build:codex)");
		if (dryRun) log("   would run: npm run build:codex");
		else {
			const r = run("npm", ["run", "build:codex"], { cwd: repoRoot, env: { ...process.env, AGY_PLUGIN_DIR: agyDest }, stdio: "inherit" });
			if (r.status !== 0) throw new Error("npm run build:codex failed");
		}
	}

	for (const p of plan) {
		if (!p.run) {
			outcome.push({ id: p.agent.label, status: p.skipped ? "skipped" : "not-detected", note: "" });
			continue;
		}
		log(`\n== ${p.agent.label}`);
		try {
			const r = await p.agent.integrate();
			log(`   ${r.status}: ${r.note}`);
			outcome.push({ id: p.agent.label, ...r });
		} catch (err) {
			const note = err instanceof Error ? err.message : String(err);
			log(`   FAILED: ${note}`);
			outcome.push({ id: p.agent.label, status: "failed", note });
		}
	}

	if (!flags.has("--skip-kit")) {
		log("\n== Satellite kit");
		try {
			const src = path.join(repoRoot, "remote", "mac-ssh", "dist");
			if (!dryRun) requireKit(src);
			if (dryRun) log(`   would sync ${src}/* -> ${kitStage}`);
			else {
				syncDirContents(src, kitStage);
				log("   staged");
			}
			outcome.push({ id: "Satellite kit", status: dryRun ? "planned" : "staged", note: kitStage });
		} catch (err) {
			outcome.push({ id: "Satellite kit", status: "failed", note: err instanceof Error ? err.message : String(err) });
		}
	}

	log("\n== summary");
	for (const o of outcome) log(`   ${o.id.padEnd(14)} ${o.status}${o.note ? ` - ${o.note}` : ""}`);
	const failed = outcome.filter((o) => o.status === "failed");
	const needs = outcome.filter((o) => o.status === "needs-action");
	log(`\n${failed.length ? "DEPLOY FINISHED WITH FAILURES" : needs.length ? "DONE (some manual action needed)" : "DONE"}${dryRun ? " (dry run, nothing changed)" : ""}`);
	if (failed.length) process.exit(1);
}

function requireKit(src) {
	if (!fs.existsSync(path.join(src, "setup-mac-hosts.mjs"))) throw new Error(`${src} is not built; run without --skip-build`);
}

main().catch((err) => {
	console.error(`\nDEPLOY FAILED: ${err instanceof Error ? err.message : String(err)}`);
	process.exit(1);
});
