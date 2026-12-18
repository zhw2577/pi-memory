import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const BUNDLE_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOME = process.env.HOME || os.homedir();
const REMOTE_HOME = process.env.AGENT_MEMORY_REMOTE_HOME || path.join(HOME, ".agent-memory-remote");

const BEGIN_MARKER = "# BEGIN agent-memory-ssh";
const END_MARKER = "# END agent-memory-ssh";

function loadEnvFile(envPath) {
	if (!fs.existsSync(envPath)) return;
	try {
		for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;
			const clean = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
			const eq = clean.indexOf("=");
			if (eq <= 0) continue;
			const key = clean.slice(0, eq).trim();
			if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || process.env[key] !== undefined) continue;
			let val = clean.slice(eq + 1).trim();
			if (
				val.length >= 2 &&
				((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
			) {
				val = val.slice(1, -1);
			}
			process.env[key] = val;
		}
	} catch {}
}

function loadOptionalDotEnv() {
	for (const candidate of [
		path.join(process.cwd(), ".env"),
		path.resolve(BUNDLE_DIR, "..", "..", ".env"),
		path.resolve(BUNDLE_DIR, "..", "..", "..", ".env"),
		path.join(REMOTE_HOME, ".env"),
	]) {
		loadEnvFile(candidate);
	}
}

function parseArgs(argv) {
	const [subcommand = "install", ...rest] = argv;
	const opts = {
		subcommand,
		sshTarget: (process.env.AGENT_MEMORY_SSH_TARGET || "").trim(),
		remoteScriptsDir: (process.env.AGENT_MEMORY_REMOTE_SCRIPTS_DIR || "").trim(),
		sshBin: (process.env.AGENT_MEMORY_SSH_BIN || "/usr/bin/ssh").trim(),
		skipVerify: false,
	};
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i];
		if (arg === "--ssh-target" && rest[i + 1]) {
			opts.sshTarget = rest[++i];
		} else if (arg === "--remote-scripts-dir" && rest[i + 1]) {
			opts.remoteScriptsDir = rest[++i];
		} else if (arg === "--ssh-bin" && rest[i + 1]) {
			opts.sshBin = rest[++i];
		} else if (arg === "--skip-verify") {
			opts.skipVerify = true;
		} else if (!arg.startsWith("-") && !opts.sshTarget) {
			opts.sshTarget = arg;
		}
	}
	return opts;
}

function detectRemoteScriptsDir(sshBin, sshTarget) {
	const probeScript = [
		'const fs = require("node:fs");',
		'const os = require("node:os");',
		'const path = require("node:path");',
		"const home = os.homedir();",
		"const candidates = [",
		'  path.join(home, ".gemini", "config", "plugins", "agent-memory", "scripts"),',
		'  path.join(home, ".codex", "plugins", "cache", "pi-memory-local", "codex-memory", "0.1.0", "scripts"),',
		"];",
		"for (const dir of candidates) {",
		'  if (fs.existsSync(path.join(dir, "memory-mcp.mjs"))) {',
		'    process.stdout.write(dir.replace(/\\\\/g, "/"));',
		"    process.exit(0);",
		"  }",
		"}",
		"process.exit(2);",
	].join("\n");

	const res = spawnSync(
		sshBin,
		["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=6", sshTarget, "node"],
		{ input: probeScript, encoding: "utf8", timeout: 12_000 },
	);
	if (res.error || res.status !== 0) {
		const detail = (res.stderr || res.error?.message || `exit=${res.status ?? "err"}`).trim();
		throw new Error(
			`Could not auto-detect Memory Brain scripts directory on ${sshTarget} (${detail}). Pass --remote-scripts-dir <path> or set AGENT_MEMORY_REMOTE_SCRIPTS_DIR in .env.`,
		);
	}
	const detected = res.stdout.trim().split(/\r?\n/).pop()?.trim() || "";
	if (!detected) {
		throw new Error(
			`Memory Brain scripts directory not found on ${sshTarget}. Ensure the Memory Brain has installed Antigravity/Codex scripts, or pass --remote-scripts-dir <path>.`,
		);
	}
	return detected;
}

function validateSafeToken(label, value, pattern) {
	if (!value || value.startsWith("-") || !pattern.test(value)) {
		throw new Error(`Invalid ${label}: "${value}"`);
	}
}

function findExecutable(name) {
	const candidates = [
		...(process.env.PATH ? process.env.PATH.split(path.delimiter) : []),
		"/opt/homebrew/bin",
		"/usr/local/bin",
		path.join(HOME, ".local", "bin"),
		path.join(HOME, ".bun", "bin"),
		path.join(HOME, ".volta", "bin"),
		// ChatGPT desktop app bundles the Codex CLI without putting it on PATH.
		"/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin",
		path.join(HOME, "Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin"),
	];
	for (const dir of candidates) {
		if (!dir) continue;
		const full = path.join(dir, name);
		try {
			fs.accessSync(full, fs.constants.X_OK);
			return full;
		} catch {}
	}
	return null;
}

async function verifyRemoteMcpWithRetry(sshBin, sshTarget, remoteScriptsDir) {
	try {
		await verifyRemoteMcp(sshBin, sshTarget, remoteScriptsDir);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		// A Memory Brain that just finished a write may be busy with background qmd work; retry timeouts once.
		if (!/timed out|ETIMEDOUT/i.test(msg)) throw err;
		console.log(`      ! ${msg}; retrying once...`);
		await verifyRemoteMcp(sshBin, sshTarget, remoteScriptsDir);
	}
}

function readJsonIfExists(filePath) {
	try {
		return fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, "utf8")) : null;
	} catch {
		return null;
	}
}

/** True when any earlier install backed up a settings.json that still listed npm:pi-memory. */
function earlierBackupHadLocalPiMemory() {
	const backupsRoot = path.join(REMOTE_HOME, "backups");
	let stamps = [];
	try {
		stamps = fs.readdirSync(backupsRoot).sort();
	} catch {
		return false;
	}
	for (const stamp of stamps) {
		const saved = readJsonIfExists(path.join(backupsRoot, stamp, "pi-settings.json.bak"));
		if (Array.isArray(saved?.packages) && saved.packages.includes("npm:pi-memory")) return true;
	}
	return false;
}

async function verifyRemoteMcp(sshBin, sshTarget, remoteScriptsDir) {
	console.log(`[1/4] Verifying SSH transport to Memory Brain (${sshTarget})...`);
	const snap = spawnSync(
		sshBin,
		[
			"-T",
			"-n",
			"-o",
			"BatchMode=yes",
			"-o",
			"ConnectTimeout=6",
			sshTarget,
			`node ${remoteScriptsDir}/session-start.mjs --format pi --remote`,
		],
		{ encoding: "utf8", timeout: 20_000 },
	);
	if (snap.error || snap.status !== 0) {
		throw new Error(
			`SSH SessionStart check failed (status=${snap.status ?? "err"}): ${(snap.stderr || snap.error?.message || "").trim()}`,
		);
	}
	const snapJson = JSON.parse(snap.stdout.trim());
	if (!snapJson.ok) {
		throw new Error(`Remote session-start returned ok=false: ${snap.stdout.trim()}`);
	}

	const mcpResult = await new Promise((resolve, reject) => {
		const child = spawn(
			sshBin,
			[
				"-T",
				"-o",
				"BatchMode=yes",
				"-o",
				"ConnectTimeout=6",
				sshTarget,
				`node ${remoteScriptsDir}/memory-mcp.mjs --harness agy`,
			],
			{ stdio: ["pipe", "pipe", "pipe"] },
		);
		let stderr = "";
		let settled = false;
		const finish = (err, val) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			try {
				child.stdin.end();
				child.kill("SIGTERM");
			} catch {}
			if (err) reject(err);
			else resolve(val);
		};
		const timer = setTimeout(() => finish(new Error("MCP handshake over SSH timed out after 30s")), 30_000);
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (c) => {
			stderr += c;
		});
		child.once("error", (err) => finish(err));
		child.once("exit", (code) => {
			if (!settled) finish(new Error(`Remote MCP exited prematurely (code=${code}): ${stderr.trim()}`));
		});
		const rl = createInterface({ input: child.stdout });
		rl.on("line", (line) => {
			const trimmed = line.trim();
			if (!trimmed.startsWith("{")) return;
			let msg;
			try {
				msg = JSON.parse(trimmed);
			} catch {
				return;
			}
			if (msg.id === 1) {
				if (msg.error) return finish(new Error(`MCP initialize error: ${JSON.stringify(msg.error)}`));
				child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
				child.stdin.write(
					`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memory_status", arguments: {} } })}\n`,
				);
			} else if (msg.id === 2) {
				if (msg.error || msg.result?.isError) {
					return finish(new Error(`MCP memory_status failed: ${JSON.stringify(msg.error || msg.result)}`));
				}
				finish(null, msg.result?.content?.[0]?.text || "");
			}
		});
		child.stdin.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: {
					protocolVersion: "2025-11-25",
					capabilities: {},
					clientInfo: { name: "mac-installer-preflight", version: "0.2.0" },
				},
			})}\n`,
		);
	});

	const summaryLine =
		String(mcpResult)
			.split("\n")
			.find((l) => l.includes("Memory dir:")) || "Remote MCP memory_status OK";
	console.log(`      ✓ Connected! (${summaryLine.replace(/^-\s*/, "")})`);
}

function writeLfFile(filePath, content, mode) {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, content.replace(/\r\n/g, "\n"), "utf8");
	if (mode !== undefined) {
		try {
			fs.chmodSync(filePath, mode);
		} catch {}
	}
}

function upsertCodexConfigToml(existingToml, sshBin, sshTarget, remoteScriptsDir) {
	const cleaned = removeManagedBlock(existingToml);
	const lines = cleaned.replace(/\r\n/g, "\n").split("\n");

	// Ensure [features] has hooks = true and memories = false without clobbering other feature flags.
	let featStart = -1;
	let featEnd = lines.length;
	for (let i = 0; i < lines.length; i++) {
		const sec = lines[i].match(/^\s*\[([^\]]+)\]\s*$/);
		if (sec) {
			if (sec[1].trim() === "features") {
				featStart = i;
			} else if (featStart !== -1 && featEnd === lines.length) {
				featEnd = i;
			}
		}
	}
	if (featStart === -1) {
		if (lines.length > 0 && lines[lines.length - 1].trim() !== "") lines.push("");
		lines.push("[features]", "hooks = true", "memories = false");
	} else {
		let sawHooks = false;
		let sawMemories = false;
		for (let i = featStart + 1; i < featEnd; i++) {
			if (/^\s*hooks\s*=/.test(lines[i])) {
				lines[i] = "hooks = true";
				sawHooks = true;
			} else if (/^\s*memories\s*=/.test(lines[i])) {
				lines[i] = "memories = false";
				sawMemories = true;
			}
		}
		const inserts = [];
		if (!sawHooks) inserts.push("hooks = true");
		if (!sawMemories) inserts.push("memories = false");
		if (inserts.length > 0) {
			lines.splice(featStart + 1, 0, ...inserts);
		}
	}

	// Remove any pre-existing unmanaged [mcp_servers.agent_memory] section to avoid TOML duplicate table error.
	const filtered = [];
	let skippingAgentMemory = false;
	for (const line of lines) {
		const sec = line.match(/^\s*\[([^\]]+)\]\s*$/);
		if (sec) {
			skippingAgentMemory = sec[1].trim() === "mcp_servers.agent_memory";
		}
		if (!skippingAgentMemory) filtered.push(line);
	}

	while (filtered.length > 0 && filtered[filtered.length - 1].trim() === "") {
		filtered.pop();
	}

	const mcpArgs = [
		"-T",
		"-o",
		"BatchMode=yes",
		"-o",
		"ConnectTimeout=5",
		"-o",
		"ServerAliveInterval=30",
		"-o",
		"ServerAliveCountMax=2",
		sshTarget,
		`node ${remoteScriptsDir}/memory-mcp.mjs --harness codex`,
	];

	const block = [
		"",
		BEGIN_MARKER,
		"[mcp_servers.agent_memory]",
		`command = ${JSON.stringify(sshBin)}`,
		`args = [${mcpArgs.map((a) => JSON.stringify(a)).join(", ")}]`,
		"startup_timeout_sec = 20",
		END_MARKER,
		"",
	].join("\n");

	return `${filtered.join("\n")}\n${block}`;
}

function removeManagedBlock(toml) {
	if (!toml) return "";
	const normalized = toml.replace(/\r\n/g, "\n");
	const re = new RegExp(`\\n?${BEGIN_MARKER}[\\s\\S]*?${END_MARKER}\\n?`, "g");
	return normalized.replace(re, "\n");
}

async function trustCodexHookIfAvailable(codexBin, marketplaceDir) {
	for (const args of [
		["plugin", "marketplace", "add", marketplaceDir, "--json"],
		["plugin", "add", "codex-memory@pi-memory-local", "--json"],
	]) {
		const res = spawnSync(codexBin, args, { encoding: "utf8", timeout: 15_000 });
		if (res.error || res.status !== 0) {
			return { registered: false, trusted: false, note: (res.stderr || res.error?.message || "").trim() };
		}
	}

	// Trust only codex-memory@pi-memory-local via Codex app-server config API.
	return new Promise((resolve) => {
		const server = spawn(codexBin, ["app-server", "--stdio", "--enable", "hooks"], {
			stdio: ["pipe", "pipe", "pipe"],
		});
		let id = 0;
		const pending = new Map();
		let done = false;
		const finish = (val) => {
			if (done) return;
			done = true;
			for (const [, p] of pending) clearTimeout(p.timer);
			pending.clear();
			try {
				server.kill("SIGTERM");
			} catch {}
			resolve(val);
		};
		const overall = setTimeout(() => finish({ registered: true, trusted: false, note: "app-server timeout" }), 12_000);
		createInterface({ input: server.stdout }).on("line", (line) => {
			try {
				const msg = JSON.parse(line);
				if (pending.has(msg.id)) {
					const entry = pending.get(msg.id);
					pending.delete(msg.id);
					clearTimeout(entry.timer);
					msg.error ? entry.reject(new Error(JSON.stringify(msg.error))) : entry.resolve(msg.result);
				}
			} catch {}
		});
		const rpc = (method, params) =>
			new Promise((resRpc, rejRpc) => {
				const key = ++id;
				const timer = setTimeout(() => {
					pending.delete(key);
					rejRpc(new Error(`timeout: ${method}`));
				}, 6_000);
				pending.set(key, { resolve: resRpc, reject: rejRpc, timer });
				server.stdin.write(`${JSON.stringify({ id: key, method, params })}\n`);
			});

		(async () => {
			try {
				await rpc("initialize", {
					clientInfo: { name: "agent-memory-mac-setup", version: "0.2.0" },
					capabilities: { experimentalApi: true },
				});
				server.stdin.write('{"method":"initialized"}\n');
				const thread = (await rpc("thread/start", { cwd: HOME, ephemeral: true })).thread;
				const hooks = await rpc("hooks/list", { threadId: thread.id });
				const target = (hooks?.data || [])
					.flatMap((e) => e.hooks || [])
					.find((h) => h.pluginId === "codex-memory@pi-memory-local");
				if (target?.key && target?.currentHash) {
					await rpc("config/value/write", {
						keyPath: `hooks.state."${target.key}"`,
						value: { enabled: true, trusted_hash: target.currentHash },
						mergeStrategy: "upsert",
					});
					clearTimeout(overall);
					finish({ registered: true, trusted: true });
					return;
				}
				clearTimeout(overall);
				finish({ registered: true, trusted: false, note: "hook entry not found in hooks/list" });
			} catch (err) {
				clearTimeout(overall);
				finish({ registered: true, trusted: false, note: err instanceof Error ? err.message : String(err) });
			}
		})();
	});
}

async function runInstall(opts) {
	validateSafeToken("SSH target", opts.sshTarget, /^[A-Za-z0-9._@-]+$/);
	const sshBin = fs.existsSync(opts.sshBin) ? opts.sshBin : findExecutable("ssh") || "/usr/bin/ssh";

	if (!opts.remoteScriptsDir) {
		if (opts.skipVerify) {
			throw new Error(
				"Missing remote scripts directory: pass --remote-scripts-dir <path>, set AGENT_MEMORY_REMOTE_SCRIPTS_DIR in .env, or omit --skip-verify for SSH auto-detection.",
			);
		}
		console.log(`[0/4] Auto-detecting Memory Brain scripts path on ${opts.sshTarget}...`);
		opts.remoteScriptsDir = detectRemoteScriptsDir(sshBin, opts.sshTarget);
		console.log(`      ✓ Detected ${opts.remoteScriptsDir}`);
	}
	validateSafeToken("remote scripts dir", opts.remoteScriptsDir, /^[A-Za-z0-9._:/-]+$/);

	if (!opts.skipVerify) {
		await verifyRemoteMcpWithRetry(sshBin, opts.sshTarget, opts.remoteScriptsDir);
	} else {
		console.log("[1/4] Skipping live SSH check (--skip-verify).");
	}

	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const backupDir = path.join(REMOTE_HOME, "backups", stamp);
	fs.mkdirSync(backupDir, { recursive: true });

	// Persist shared runtime files in ~/.agent-memory-remote/
	const sessionStartSh = path.join(REMOTE_HOME, "session-start-ssh.sh");
	writeLfFile(
		path.join(REMOTE_HOME, "config.env"),
		[
			`SSH_BIN="${sshBin}"`,
			`SSH_TARGET="${opts.sshTarget}"`,
			`REMOTE_SCRIPTS_DIR="${opts.remoteScriptsDir}"`,
			"CONNECT_TIMEOUT=4",
			"WALL_TIMEOUT=6",
			"",
		].join("\n"),
	);
	writeLfFile(
		path.join(REMOTE_HOME, "config.json"),
		`${JSON.stringify(
			{
				sshBin,
				sshTarget: opts.sshTarget,
				remoteScriptsDir: opts.remoteScriptsDir,
				connectTimeoutSec: 5,
			},
			null,
			2,
		)}\n`,
	);

	for (const file of ["session-start-ssh.sh", "agent-memory-ssh.ts", "setup-mac-hosts.mjs", "uninstall-mac.sh"]) {
		const src = path.join(BUNDLE_DIR, file);
		const dst = path.join(REMOTE_HOME, file);
		if (fs.existsSync(src) && path.resolve(src) !== path.resolve(dst)) {
			const mode = file.endsWith(".sh") ? 0o755 : undefined;
			writeLfFile(dst, fs.readFileSync(src, "utf8"), mode);
		} else if (fs.existsSync(dst) && file.endsWith(".sh")) {
			try {
				fs.chmodSync(dst, 0o755);
			} catch {}
		}
	}

	const skillCandidates = [
		path.join(BUNDLE_DIR, "SKILL.md"),
		path.resolve(BUNDLE_DIR, "..", "..", "agy", "skills", "memory", "SKILL.md"),
		path.join(REMOTE_HOME, "SKILL.md"),
	];
	const skillSrc = skillCandidates.find((p) => fs.existsSync(p));
	if (!skillSrc) {
		throw new Error("Could not locate memory SKILL.md template alongside Satellite installer.");
	}
	const skillContent = fs.readFileSync(skillSrc, "utf8");
	writeLfFile(path.join(REMOTE_HOME, "SKILL.md"), skillContent);

	// Keep the "we removed npm:pi-memory" fact across re-installs so uninstall can still restore it.
	const previousReceipt = readJsonIfExists(path.join(REMOTE_HOME, "install-receipt.json"));

	const receipt = {
		installedAt: new Date().toISOString(),
		sshTarget: opts.sshTarget,
		remoteScriptsDir: opts.remoteScriptsDir,
		backupDir,
		agyPluginDir: path.join(HOME, ".gemini", "config", "plugins", "agent-memory"),
		codexConfigFile: path.join(HOME, ".codex", "config.toml"),
		codexCachePluginDir: path.join(HOME, ".codex", "plugins", "cache", "pi-memory-local", "codex-memory", "0.1.0"),
		piExtensionFile: path.join(HOME, ".pi", "agent", "extensions", "agent-memory-ssh.ts"),
		piSettingsFile: path.join(HOME, ".pi", "agent", "settings.json"),
		removedLocalPiMemory: Boolean(previousReceipt?.removedLocalPiMemory),
	};

	// --- [2/4] Antigravity (agy CLI & Satellite local Orca workspaces) ---
	console.log("[2/4] Configuring Antigravity (agy & Satellite Orca sessions)...");
	if (fs.existsSync(receipt.agyPluginDir)) {
		fs.cpSync(receipt.agyPluginDir, path.join(backupDir, "agy-agent-memory"), { recursive: true });
		fs.rmSync(receipt.agyPluginDir, { recursive: true, force: true });
	}
	writeLfFile(
		path.join(receipt.agyPluginDir, "plugin.json"),
		`${JSON.stringify(
			{
				name: "agent-memory",
				displayName: "Agent Memory (Satellite SSH)",
				description: "Shared Markdown memory and qmd semantic search over SSH to central Memory Brain.",
				version: "0.2.0",
				license: "MIT",
			},
			null,
			2,
		)}\n`,
	);
	writeLfFile(
		path.join(receipt.agyPluginDir, "mcp_config.json"),
		`${JSON.stringify(
			{
				mcpServers: {
					"agent-memory": {
						command: sshBin,
						args: [
							"-T",
							"-o",
							"BatchMode=yes",
							"-o",
							"ConnectTimeout=5",
							"-o",
							"ServerAliveInterval=30",
							"-o",
							"ServerAliveCountMax=2",
							opts.sshTarget,
							`node ${opts.remoteScriptsDir}/memory-mcp.mjs --harness agy`,
						],
						tools: {
							memory_search: { eager: true },
							memory_write: { eager: true },
							memory_read: { eager: true },
							scratchpad: { eager: true },
						},
					},
				},
			},
			null,
			2,
		)}\n`,
	);
	writeLfFile(
		path.join(receipt.agyPluginDir, "hooks.json"),
		`${JSON.stringify(
			{
				"agent-memory": {
					SessionStart: [
						{
							type: "command",
							command: `/bin/sh "${sessionStartSh}" --format agy`,
							timeout: 8,
						},
					],
				},
			},
			null,
			2,
		)}\n`,
	);
	writeLfFile(path.join(receipt.agyPluginDir, "skills", "memory", "SKILL.md"), skillContent);
	console.log(`      ✓ Installed ${receipt.agyPluginDir}`);

	// --- [3/4] Codex ---
	console.log("[3/4] Configuring Codex (MCP + SessionStart SSH hook)...");
	const marketplaceDir = path.join(REMOTE_HOME, "codex-marketplace");
	const codexPluginSrc = path.join(marketplaceDir, "plugins", "codex-memory");
	fs.rmSync(marketplaceDir, { recursive: true, force: true });
	writeLfFile(
		path.join(marketplaceDir, ".agents", "plugins", "marketplace.json"),
		`${JSON.stringify(
			{
				name: "pi-memory-local",
				plugins: [
					{
						name: "codex-memory",
						source: { source: "local", path: "./plugins/codex-memory" },
						policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
						category: "Productivity",
					},
				],
			},
			null,
			2,
		)}\n`,
	);
	writeLfFile(
		path.join(codexPluginSrc, ".codex-plugin", "plugin.json"),
		`${JSON.stringify(
			{
				name: "codex-memory",
				version: "0.1.0",
				description: "Share central pi-memory Markdown and qmd search with Codex over SSH.",
				hooks: "./hooks/hooks.json",
				interface: { displayName: "Codex Memory (SSH)" },
			},
			null,
			2,
		)}\n`,
	);
	writeLfFile(
		path.join(codexPluginSrc, "hooks", "hooks.json"),
		`${JSON.stringify(
			{
				hooks: {
					SessionStart: [
						{
							matcher: "^(startup|resume|clear|compact|fork)$",
							hooks: [
								{
									type: "command",
									command: `/bin/sh "${sessionStartSh}" --format codex`,
									timeout: 8,
									additionalContextLimit: 0,
									statusMessage: "Loading shared memory via SSH",
								},
							],
						},
					],
				},
			},
			null,
			2,
		)}\n`,
	);
	writeLfFile(path.join(codexPluginSrc, "skills", "memory", "SKILL.md"), skillContent);

	if (fs.existsSync(receipt.codexConfigFile)) {
		fs.copyFileSync(receipt.codexConfigFile, path.join(backupDir, "codex-config.toml.bak"));
	}
	// Materialize plugin cache directly first, then run codex CLI registration + hook trust if codex is installed.
	fs.rmSync(receipt.codexCachePluginDir, { recursive: true, force: true });
	fs.mkdirSync(path.dirname(receipt.codexCachePluginDir), { recursive: true });
	fs.cpSync(codexPluginSrc, receipt.codexCachePluginDir, { recursive: true });

	const codexBin = findExecutable("codex");
	let codexTrust = { registered: false, trusted: false, note: "codex CLI not on PATH (config & cache pre-staged)" };
	if (codexBin) {
		codexTrust = await trustCodexHookIfAvailable(codexBin, marketplaceDir);
	}

	const prevToml = fs.existsSync(receipt.codexConfigFile) ? fs.readFileSync(receipt.codexConfigFile, "utf8") : "";
	const nextToml = upsertCodexConfigToml(prevToml, sshBin, opts.sshTarget, opts.remoteScriptsDir);
	writeLfFile(receipt.codexConfigFile, nextToml);
	console.log(
		`      ✓ Updated ${receipt.codexConfigFile} (${codexTrust.trusted ? "SessionStart hook auto-trusted" : codexTrust.note || "plugin staged"})`,
	);

	// --- [4/4] Pi ---
	console.log("[4/4] Configuring Pi (remote SSH extension + 7 native tools + startup context)...");
	if (fs.existsSync(receipt.piExtensionFile)) {
		fs.copyFileSync(receipt.piExtensionFile, path.join(backupDir, "agent-memory-ssh.ts.bak"));
	}
	writeLfFile(receipt.piExtensionFile, fs.readFileSync(path.join(REMOTE_HOME, "agent-memory-ssh.ts"), "utf8"));

	if (fs.existsSync(receipt.piSettingsFile)) {
		try {
			const rawSettings = fs.readFileSync(receipt.piSettingsFile, "utf8");
			const parsed = JSON.parse(rawSettings);
			if (Array.isArray(parsed.packages) && parsed.packages.includes("npm:pi-memory")) {
				fs.copyFileSync(receipt.piSettingsFile, path.join(backupDir, "pi-settings.json.bak"));
				parsed.packages = parsed.packages.filter((p) => p !== "npm:pi-memory");
				writeLfFile(receipt.piSettingsFile, `${JSON.stringify(parsed, null, 2)}\n`);
				receipt.removedLocalPiMemory = true;
				console.log("      ✓ Disabled conflicting local npm:pi-memory in ~/.pi/agent/settings.json (backed up)");
			}
		} catch (err) {
			console.warn(
				`      ! Could not inspect ~/.pi/agent/settings.json (${err instanceof Error ? err.message : String(err)})`,
			);
		}
	}
	console.log(`      ✓ Installed ${receipt.piExtensionFile}`);

	writeLfFile(path.join(REMOTE_HOME, "install-receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`);

	console.log("\n✅ Satellite shared memory setup complete!");
	console.log(`   Memory Brain (SSH): ${opts.sshTarget}`);
	console.log(`   Brain Scripts Dir : ${opts.remoteScriptsDir}`);
	console.log(`   Antigravity       : ${receipt.agyPluginDir}`);
	console.log(`   Codex             : ${receipt.codexConfigFile}`);
	console.log(`   Pi                : ${receipt.piExtensionFile}`);
	console.log(`   Client Log        : ${path.join(REMOTE_HOME, "client.log")}`);
	console.log(`   Offline           : Strictly Fail-open (won't block session launch when away from Memory Brain)`);
	console.log(`   Uninstall         : bash "${path.join(REMOTE_HOME, "uninstall-mac.sh")}"`);
}

function runUninstall() {
	const receiptPath = path.join(REMOTE_HOME, "install-receipt.json");
	const receipt = fs.existsSync(receiptPath) ? JSON.parse(fs.readFileSync(receiptPath, "utf8")) : null;

	const agyDir = receipt?.agyPluginDir || path.join(HOME, ".gemini", "config", "plugins", "agent-memory");
	if (fs.existsSync(agyDir)) {
		fs.rmSync(agyDir, { recursive: true, force: true });
		console.log(`✓ Removed Antigravity plugin: ${agyDir}`);
	}

	const codexToml = receipt?.codexConfigFile || path.join(HOME, ".codex", "config.toml");
	if (fs.existsSync(codexToml)) {
		const cleaned = removeManagedBlock(fs.readFileSync(codexToml, "utf8"));
		writeLfFile(codexToml, cleaned);
		console.log(`✓ Removed [mcp_servers.agent_memory] from ${codexToml}`);
	}
	const codexCacheDir =
		receipt?.codexCachePluginDir ||
		path.join(HOME, ".codex", "plugins", "cache", "pi-memory-local", "codex-memory", "0.1.0");
	if (fs.existsSync(codexCacheDir)) {
		fs.rmSync(codexCacheDir, { recursive: true, force: true });
		console.log(`✓ Removed Codex cached plugin: ${codexCacheDir}`);
	}

	const piExt = receipt?.piExtensionFile || path.join(HOME, ".pi", "agent", "extensions", "agent-memory-ssh.ts");
	if (fs.existsSync(piExt)) {
		fs.rmSync(piExt, { force: true });
		console.log(`✓ Removed Pi remote extension: ${piExt}`);
	}

	const piSettingsPath = receipt?.piSettingsFile || path.join(HOME, ".pi", "agent", "settings.json");
	const shouldRestorePiMemory = Boolean(receipt?.removedLocalPiMemory) || earlierBackupHadLocalPiMemory();
	if (shouldRestorePiMemory && fs.existsSync(piSettingsPath)) {
		try {
			const parsed = JSON.parse(fs.readFileSync(piSettingsPath, "utf8"));
			parsed.packages = Array.isArray(parsed.packages) ? parsed.packages : [];
			if (!parsed.packages.includes("npm:pi-memory")) {
				parsed.packages.push("npm:pi-memory");
				writeLfFile(piSettingsPath, `${JSON.stringify(parsed, null, 2)}\n`);
				console.log(`✓ Restored npm:pi-memory in ${piSettingsPath}`);
			}
		} catch {}
	}

	console.log(`✓ Uninstall complete. Backups remain in ${path.join(REMOTE_HOME, "backups")}`);
}

loadOptionalDotEnv();
const opts = parseArgs(process.argv.slice(2));
try {
	if (opts.subcommand === "uninstall") {
		runUninstall();
	} else {
		if (!opts.sshTarget) {
			console.error(
				"Usage: bash remote/install-satellite.sh <memory-brain-ssh> [--remote-scripts-dir <path>] [--skip-verify]",
			);
			console.error("Or set AGENT_MEMORY_SSH_TARGET in .env.");
			process.exit(1);
		}
		await runInstall(opts);
	}
} catch (error) {
	console.error(`\n❌ Setup failed: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
}
