#!/usr/bin/env node
/**
 * One-shot, repeatable deployment of a freshly built pi-memory onto THIS machine (the Memory Brain).
 *
 *   npm run deploy:brain                 # build + deploy everything
 *   npm run deploy:brain -- --dry-run    # print the plan only
 *   npm run deploy:brain -- --skip-build --skip-codex
 *
 * Steps (each can be skipped):
 *   1. build            npm run build:codex
 *   2. antigravity      sync agy/dist CONTENTS into the Antigravity plugin dir (never nests `dist/`)
 *   3. codex            reinstall the plugin through Codex itself, then re-trust ONLY our own SessionStart hook
 *                       (copying files into the Codex plugin cache without this makes Codex demand re-approval)
 *   4. pi               copy index.ts into the installed pi-memory package, if one exists
 *   5. satellite kit    stage remote/mac-ssh/dist for Satellites to pull over SSH
 *   6. verify           mcp_config path, live session-start, agy plugin list, Codex hook trust
 *
 * Machine-local overrides live in the gitignored `.env` (see .env.example); nothing personal is hard-coded here.
 */
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run");
const skip = {
	build: args.has("--skip-build"),
	agy: args.has("--skip-agy"),
	codex: args.has("--skip-codex"),
	pi: args.has("--skip-pi"),
	kit: args.has("--skip-kit"),
};
if (args.has("--help") || args.has("-h")) {
	console.log(
		"Usage: node codex/deploy-brain.mjs [--dry-run] [--skip-build] [--skip-agy] [--skip-codex] [--skip-pi] [--skip-kit]",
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
const piIndexDest = path.resolve(
	process.env.PI_MEMORY_INDEX_DEST || path.join(HOME, ".pi", "agent", "npm", "node_modules", "pi-memory", "index.ts"),
);
const kitStage = path.resolve(
	process.env.AGENT_MEMORY_SATELLITE_STAGE ||
		(process.platform === "win32"
			? path.join(process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local"), "codex-memory", "mac-ssh-client")
			: path.join(HOME, ".local", "share", "codex-memory", "mac-ssh-client")),
);
const codexBin = process.env.CODEX_BIN || "codex";
const PLUGIN_ID = "codex-memory@pi-memory-local";

const results = [];
const log = (msg) => console.log(msg);
const step = (name, fn) => {
	log(`\n== ${name}`);
	return fn();
};

function run(cmd, cmdArgs, opts = {}) {
	return spawnSync(cmd, cmdArgs, { encoding: "utf8", shell: process.platform === "win32", ...opts });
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

function renderAgyMcpConfig() {
	const template = fs.readFileSync(path.join(repoRoot, "agy", "mcp_config.json"), "utf8");
	return template.replace(/__AGY_PLUGIN_ROOT__/g, agyDest.replace(/\\/g, "/"));
}

async function codexHooks(env = process.env) {
	const server = spawn(codexBin, ["app-server", "--stdio", "--enable", "hooks"], {
		env,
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
	const session = await codexHooks();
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
		const after = (await session.listOurs())[0];
		return after?.trustStatus;
	} finally {
		session.close();
	}
}

async function main() {
	log(`pi-memory Memory Brain deploy${dryRun ? " (DRY RUN)" : ""}`);
	log(`   repo            ${repoRoot}`);
	log(`   antigravity dir ${agyDest}`);
	log(`   codex home      ${codexHome}`);
	log(`   pi index        ${piIndexDest}`);
	log(`   satellite kit   ${kitStage}`);

	if (!skip.build) {
		step("1. build (npm run build:codex)", () => {
			if (dryRun) return log("   would run: npm run build:codex");
			const r = run("npm", ["run", "build:codex"], { cwd: repoRoot, env: { ...process.env, AGY_PLUGIN_DIR: agyDest }, stdio: "inherit" });
			if (r.status !== 0) throw new Error("npm run build:codex failed");
		});
		results.push("build");
	}

	if (!skip.agy) {
		step("2. Antigravity plugin", () => {
			const src = path.join(repoRoot, "agy", "dist");
			if (!fs.existsSync(path.join(src, "scripts", "memory-mcp.mjs"))) throw new Error(`${src} is not built; run without --skip-build`);
			if (dryRun) return log(`   would sync ${src}/* -> ${agyDest}`);
			syncDirContents(src, agyDest);
			fs.writeFileSync(path.join(agyDest, "mcp_config.json"), renderAgyMcpConfig(), "utf8");
			if (fs.existsSync(path.join(agyDest, "dist"))) throw new Error("nested dist/ detected in plugin dir");
			log("   synced; mcp_config.json rendered for this machine");
		});
		results.push("antigravity");
	}

	if (!skip.codex) {
		await (async () => {
			log("\n== 3. Codex plugin + hook trust");
			const src = path.join(repoRoot, "codex", "dist");
			if (!fs.existsSync(path.join(src, "scripts", "memory-mcp.mjs"))) throw new Error(`${src} is not built; run without --skip-build`);
			if (dryRun) return log(`   would back up config.toml, run '${codexBin} plugin add ${PLUGIN_ID}', then re-trust the ${PLUGIN_ID} SessionStart hook`);
			const cfg = path.join(codexHome, "config.toml");
			if (fs.existsSync(cfg)) {
				const bak = `${cfg}.before-deploy-${new Date().toISOString().replace(/[:.]/g, "-")}.bak`;
				fs.copyFileSync(cfg, bak);
				log(`   backed up config.toml -> ${bak}`);
			}
			let add = run(codexBin, ["plugin", "add", PLUGIN_ID, "--json"]);
			if (add.status !== 0) {
				log("   plugin add failed; registering the local marketplace once and retrying");
				const mk = run(codexBin, ["plugin", "marketplace", "add", repoRoot, "--json"]);
				if (mk.status !== 0) throw new Error(`codex plugin marketplace add failed: ${(mk.stderr || mk.stdout || "").trim()}`);
				add = run(codexBin, ["plugin", "add", PLUGIN_ID, "--json"]);
			}
			if (add.status !== 0) throw new Error(`codex plugin add failed: ${(add.stderr || add.stdout || "").trim()}`);
			log("   plugin reinstalled through Codex");
			const status = await retrustOwnHook();
			if (status !== "trusted") throw new Error(`hook trustStatus is '${status}', expected 'trusted'`);
			log("   SessionStart hook trusted");
		})();
		results.push("codex");
	}

	if (!skip.pi) {
		step("4. Pi index.ts", () => {
			if (!fs.existsSync(path.dirname(piIndexDest))) return log(`   skipped: ${path.dirname(piIndexDest)} does not exist (Pi package not installed here)`);
			if (dryRun) return log(`   would copy index.ts -> ${piIndexDest}`);
			fs.copyFileSync(path.join(repoRoot, "index.ts"), piIndexDest);
			log("   copied");
			results.push("pi");
		});
	}

	if (!skip.kit) {
		step("5. Satellite kit", () => {
			const src = path.join(repoRoot, "remote", "mac-ssh", "dist");
			if (!fs.existsSync(path.join(src, "setup-mac-hosts.mjs"))) throw new Error(`${src} is not built; run without --skip-build`);
			if (dryRun) return log(`   would sync ${src}/* -> ${kitStage}`);
			syncDirContents(src, kitStage);
			log("   staged");
		});
		results.push("satellite-kit");
	}

	step("6. verify", () => {
		if (dryRun) return log("   (skipped in dry run)");
		if (!skip.agy) {
			const mcp = fs.readFileSync(path.join(agyDest, "mcp_config.json"), "utf8");
			if (mcp.includes("__AGY_PLUGIN_ROOT__")) throw new Error("mcp_config.json still has the placeholder");
			if (!mcp.includes(agyDest.replace(/\\/g, "/"))) throw new Error("mcp_config.json does not point at the deployed plugin dir");
			const live = run(process.execPath, [path.join(agyDest, "scripts", "session-start.mjs"), "--format", "pi", "--remote"], { shell: false });
			const parsed = JSON.parse((live.stdout || "").trim() || "{}");
			if (live.status !== 0 || !parsed.ok) throw new Error(`live session-start check failed: ${(live.stderr || "").trim()}`);
			log(`   session-start OK (${String(parsed.context || "").length} chars of context)`);
			const listed = run("agy", ["plugin", "list"]);
			if (listed.status === 0) log(`   agy: ${/agent-memory \(enabled/.test(listed.stdout) ? "agent-memory enabled" : "agent-memory NOT reported enabled"}`);
		}
	});

	log(`\nDONE: ${results.join(", ") || "nothing"}${dryRun ? " (dry run, nothing changed)" : ""}`);
}

main().catch((err) => {
	console.error(`\nDEPLOY FAILED: ${err instanceof Error ? err.message : String(err)}`);
	process.exit(1);
});
