import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptsDir = fileURLToPath(new URL("../dist/scripts", import.meta.url)).replace(/\\/g, "/");
const macSrcDir = fileURLToPath(new URL("../../remote/mac-ssh", import.meta.url));
const macDistDir = fileURLToPath(new URL("../../remote/mac-ssh/dist", import.meta.url));
const agyRootDir = fileURLToPath(new URL("../../agy", import.meta.url));

let root;
let fakeHome;
let remoteHome;
let memoryDir;
let sshShimPath;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "mac-ssh-memory-test-"));
	fakeHome = path.join(root, "mac-home");
	remoteHome = path.join(fakeHome, ".agent-memory-remote");
	memoryDir = path.join(root, "central-memory");
	fs.mkdirSync(fakeHome, { recursive: true });
	fs.mkdirSync(memoryDir, { recursive: true });
	fs.writeFileSync(path.join(memoryDir, "MEMORY.md"), "# Durable Fact\nMac SSH bridge works!\n", "utf8");

	// Create a cross-platform fake ssh executable shim that parses ssh flags and runs `node <script> ...` locally.
	const shimMjs = path.join(root, "fake-ssh.mjs");
	fs.writeFileSync(
		shimMjs,
		[
			'import { spawn } from "node:child_process";',
			'if (process.env.FAKE_SSH_OFFLINE === "1") { console.error("ssh: connect timeout"); process.exit(255); }',
			"const argv = process.argv.slice(2);",
			"let i = 0;",
			"while (i < argv.length) {",
			'  if (argv[i] === "-T" || argv[i] === "-n") { i++; continue; }',
			'  if (argv[i] === "-o" || argv[i] === "-p" || argv[i] === "-i" || argv[i] === "-J") { i += 2; continue; }',
			"  break;",
			"}",
			"// argv[i] is sshTarget, argv[i + 1..] is remote command",
			'const remoteCmd = argv.slice(i + 1).join(" ").trim();',
			'const parts = remoteCmd.split(/\\s+/);',
			'const exe = parts[0] === "node" ? process.execPath : parts[0];',
			'const childEnv = { ...process.env };',
			'if (process.env.FAKE_BRAIN_HOME) { childEnv.HOME = process.env.FAKE_BRAIN_HOME; childEnv.USERPROFILE = process.env.FAKE_BRAIN_HOME; }',
			'const child = spawn(exe, parts.slice(1), { stdio: "inherit", env: childEnv });',
			'child.on("exit", (code) => process.exit(code ?? 1));',
		].join("\n"),
		"utf8",
	);

	if (process.platform === "win32") {
		// Node >=20.12 blocks spawning .cmd/.bat without shell:true (CVE-2024-27980), while macOS /usr/bin/ssh is a native binary.
		// Compile a tiny native .exe forwarder using built-in Windows .NET csc.exe so spawn/execFile work without shell:true.
		sshShimPath = path.join(root, "fake-ssh.exe");
		const csPath = path.join(root, "FakeSsh.cs");
		const esc = (s) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
		fs.writeFileSync(
			csPath,
			[
				"using System;",
				"using System.Diagnostics;",
				"using System.Text;",
				"class Program {",
				"  static int Main(string[] args) {",
				"    var sb = new StringBuilder();",
				`    sb.Append("\\"${esc(shimMjs)}\\"");`,
				"    foreach (var a in args) { sb.Append(' '); sb.Append('\"'); sb.Append(a.Replace(\"\\\"\", \"\\\\\\\"\")); sb.Append('\"'); }",
				"    var psi = new ProcessStartInfo {",
				`      FileName = "${esc(process.execPath)}",`,
				"      Arguments = sb.ToString(),",
				"      UseShellExecute = false",
				"    };",
				"    var p = Process.Start(psi);",
				"    p.WaitForExit();",
				"    return p.ExitCode;",
				"  }",
				"}",
			].join("\r\n"),
			"utf8",
		);
		const csc = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";
		const compiled = spawnSync(csc, ["/nologo", "/target:exe", `/out:${sshShimPath}`, csPath], {
			encoding: "utf8",
			timeout: 15_000,
		});
		assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
	} else {
		sshShimPath = path.join(root, "fake-ssh");
		fs.writeFileSync(sshShimPath, `#!/bin/sh\nexec "${process.execPath}" "${shimMjs}" "$@"\n`, "utf8");
		fs.chmodSync(sshShimPath, 0o755);
	}
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

test("session-start supports --remote for codex/agy and --format pi without leaking Windows fallback paths", () => {
	const env = { ...process.env, AGENT_MEMORY_DIR: memoryDir, PI_MEMORY_QMD_UPDATE: "off" };
	const ssPath = path.join(scriptsDir, "session-start.mjs");

	const piRes = spawnSync(process.execPath, [ssPath, "--format", "pi", "--remote"], {
		env,
		encoding: "utf8",
		timeout: 5_000,
	});
	assert.equal(piRes.status, 0, piRes.stderr);
	const piJson = JSON.parse(piRes.stdout);
	assert.equal(piJson.ok, true);
	assert.match(piJson.context, /Mac SSH bridge works!/);

	const codexRes = spawnSync(process.execPath, [ssPath, "--format", "codex", "--remote"], {
		env,
		input: JSON.stringify({ hook_event_name: "SessionStart", source: "startup" }),
		encoding: "utf8",
		timeout: 5_000,
	});
	assert.equal(codexRes.status, 0, codexRes.stderr);
	const codexCtx = JSON.parse(codexRes.stdout).hookSpecificOutput.additionalContext;
	assert.match(codexCtx, /Remote memory directory \(via SSH\)/);
	assert.doesNotMatch(codexCtx, /CLI fallback: node/);
	assert.match(codexCtx, /Mac SSH bridge works!/);

	const agyRes = spawnSync(process.execPath, [ssPath, "--format", "agy", "--remote"], {
		env,
		encoding: "utf8",
		timeout: 5_000,
	});
	assert.equal(agyRes.status, 0, agyRes.stderr);
	const agyCtx = JSON.parse(agyRes.stdout).injectSteps[0].systemMessage.systemMessage;
	assert.match(agyCtx, /Remote memory directory \(via SSH\)/);
	assert.match(agyCtx, /Mac SSH bridge works!/);
});

test("setup-mac-hosts installs and cleanly uninstalls Antigravity, Codex, and Pi configs", () => {
	const codexDir = path.join(fakeHome, ".codex");
	const piAgentDir = path.join(fakeHome, ".pi", "agent");
	fs.mkdirSync(codexDir, { recursive: true });
	fs.mkdirSync(piAgentDir, { recursive: true });
	fs.writeFileSync(
		path.join(codexDir, "config.toml"),
		'model = "gpt-5"\n\n[features]\njs_repl = false\n',
		"utf8",
	);
	fs.writeFileSync(
		path.join(piAgentDir, "settings.json"),
		JSON.stringify({ packages: ["npm:pi-mcp-adapter", "npm:pi-memory"] }, null, 2),
		"utf8",
	);

	const env = {
		...process.env,
		HOME: fakeHome,
		USERPROFILE: fakeHome,
		PATH: "", // Ensure local Windows codex binary is not invoked against fakeHome
		AGENT_MEMORY_REMOTE_HOME: remoteHome,
		AGENT_MEMORY_DIR: memoryDir,
		PI_MEMORY_QMD_UPDATE: "off",
	};

	const installRes = spawnSync(
		process.execPath,
		[
			path.join(macDistDir, "setup-mac-hosts.mjs"),
			"install",
			"--ssh-target",
			"memory-brain",
			"--remote-scripts-dir",
			scriptsDir,
			"--ssh-bin",
			sshShimPath,
		],
		{ env, encoding: "utf8", timeout: 20_000 },
	);
	assert.equal(installRes.status, 0, `stdout=${installRes.stdout}\nstderr=${installRes.stderr}`);

	assert.match(installRes.stdout, /\/hooks.*fresh session/i);
	assert.doesNotMatch(installRes.stdout, /auto-trusted/);
	assert.doesNotMatch(fs.readFileSync(path.join(macDistDir, "setup-mac-hosts.mjs"), "utf8"), /config\/value\/write|trusted_hash|trusted_content_hash/);

	// 1. Verify Antigravity plugin layout
	const agyMcp = JSON.parse(
		fs.readFileSync(path.join(fakeHome, ".gemini", "config", "plugins", "agent-memory", "mcp_config.json"), "utf8"),
	);
	assert.equal(agyMcp.mcpServers["agent-memory"].command, sshShimPath);
	assert.ok(agyMcp.mcpServers["agent-memory"].args.includes("memory-brain"));

	// 2. Verify Codex config.toml preserves existing settings while enabling hooks & remote MCP
	const toml = fs.readFileSync(path.join(codexDir, "config.toml"), "utf8");
	assert.match(toml, /model = "gpt-5"/);
	assert.match(toml, /js_repl = false/);
	assert.match(toml, /hooks = true/);
	assert.match(toml, /memories = false/);
	assert.match(toml, /\[mcp_servers\.agent_memory\]/);
	assert.match(toml, /--harness codex/);

	// 3. Verify Pi extension installed & conflicting local npm:pi-memory removed
	assert.ok(fs.existsSync(path.join(piAgentDir, "extensions", "agent-memory-ssh.ts")));
	const piSettingsAfter = JSON.parse(fs.readFileSync(path.join(piAgentDir, "settings.json"), "utf8"));
	assert.deepEqual(piSettingsAfter.packages, ["npm:pi-mcp-adapter"]);

	// 4. Verify shell files in dist have pure LF line endings (no CRLF)
	for (const shName of ["install-mac.sh", "uninstall-mac.sh", "session-start-ssh.sh"]) {
		const raw = fs.readFileSync(path.join(macDistDir, shName), "utf8");
		assert.equal(raw.includes("\r\n"), false, `${shName} must use LF line endings for macOS`);
	}

	// 5. Verify uninstall restores original state
	const uninstallRes = spawnSync(
		process.execPath,
		[path.join(macDistDir, "setup-mac-hosts.mjs"), "uninstall"],
		{ env, encoding: "utf8", timeout: 10_000 },
	);
	assert.equal(uninstallRes.status, 0, uninstallRes.stderr);
	assert.equal(fs.existsSync(path.join(fakeHome, ".gemini", "config", "plugins", "agent-memory")), false);
	assert.equal(fs.existsSync(path.join(piAgentDir, "extensions", "agent-memory-ssh.ts")), false);
	const restoredToml = fs.readFileSync(path.join(codexDir, "config.toml"), "utf8");
	assert.doesNotMatch(restoredToml, /\[mcp_servers\.agent_memory\]/);
	const restoredPi = JSON.parse(fs.readFileSync(path.join(piAgentDir, "settings.json"), "utf8"));
	assert.ok(restoredPi.packages.includes("npm:pi-memory"));
});

test("uninstall still restores npm:pi-memory after a re-install and when the receipt flag was lost", () => {
	const codexDir = path.join(fakeHome, ".codex");
	const piAgentDir = path.join(fakeHome, ".pi", "agent");
	fs.mkdirSync(codexDir, { recursive: true });
	fs.mkdirSync(piAgentDir, { recursive: true });
	fs.writeFileSync(path.join(codexDir, "config.toml"), 'model = "gpt-5"\n', "utf8");
	const settingsPath = path.join(piAgentDir, "settings.json");
	fs.writeFileSync(settingsPath, JSON.stringify({ packages: ["npm:pi-mcp-adapter", "npm:pi-memory"] }, null, 2), "utf8");

	const env = {
		...process.env,
		HOME: fakeHome,
		USERPROFILE: fakeHome,
		PATH: "",
		AGENT_MEMORY_REMOTE_HOME: remoteHome,
		AGENT_MEMORY_DIR: memoryDir,
		PI_MEMORY_QMD_UPDATE: "off",
	};
	const install = () =>
		spawnSync(
			process.execPath,
			[
				path.join(macDistDir, "setup-mac-hosts.mjs"),
				"install",
				"--ssh-target",
				"memory-brain",
				"--remote-scripts-dir",
				scriptsDir,
				"--ssh-bin",
				sshShimPath,
			],
			{ env, encoding: "utf8", timeout: 30_000 },
		);
	const uninstall = () =>
		spawnSync(process.execPath, [path.join(macDistDir, "setup-mac-hosts.mjs"), "uninstall"], {
			env,
			encoding: "utf8",
			timeout: 15_000,
		});
	const packages = () => JSON.parse(fs.readFileSync(settingsPath, "utf8")).packages;

	// First install strips npm:pi-memory; the second install finds nothing to strip and used to overwrite the receipt flag.
	assert.equal(install().status, 0);
	assert.deepEqual(packages(), ["npm:pi-mcp-adapter"]);
	assert.equal(install().status, 0);
	const receiptPath = path.join(remoteHome, "install-receipt.json");
	assert.equal(JSON.parse(fs.readFileSync(receiptPath, "utf8")).removedLocalPiMemory, true);
	assert.equal(uninstall().status, 0);
	assert.ok(packages().includes("npm:pi-memory"), "npm:pi-memory must be restored after install -> install -> uninstall");

	// Receipts already overwritten by the old behaviour (flag=false) are recovered from the earliest settings backup.
	assert.equal(install().status, 0);
	assert.deepEqual(packages(), ["npm:pi-mcp-adapter"]);
	const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
	receipt.removedLocalPiMemory = false;
	fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), "utf8");
	assert.equal(uninstall().status, 0);
	assert.ok(packages().includes("npm:pi-memory"), "npm:pi-memory must be restored from the settings backup");
});

test("source installer loads .env target, auto-detects Brain scripts over SSH, and build expands AGY template without mutating source", () => {
	// 1. Checked-in agy/mcp_config.json stays generic; built agy/dist/mcp_config.json expands __AGY_PLUGIN_ROOT__
	const agyTemplate = fs.readFileSync(path.join(agyRootDir, "mcp_config.json"), "utf8");
	assert.match(agyTemplate, /__AGY_PLUGIN_ROOT__\/scripts\/memory-mcp\.mjs/);
	const agyBuilt = fs.readFileSync(path.join(agyRootDir, "dist", "mcp_config.json"), "utf8");
	assert.equal(agyBuilt.includes("__AGY_PLUGIN_ROOT__"), false);
	assert.match(agyBuilt, /scripts\/memory-mcp\.mjs/);

	// 2. Direct source execution (remote/mac-ssh/setup-mac-hosts.mjs, no npm build on Satellite) reads .env and auto-detects Brain dir
	const brainHome = path.join(root, "brain-home");
	const brainScripts = path.join(brainHome, ".gemini", "config", "plugins", "agent-memory", "scripts");
	fs.mkdirSync(path.dirname(brainScripts), { recursive: true });
	fs.cpSync(scriptsDir, brainScripts, { recursive: true });

	const envCwd = path.join(root, "satellite-repo");
	fs.mkdirSync(envCwd, { recursive: true });
	fs.writeFileSync(path.join(envCwd, ".env"), 'AGENT_MEMORY_SSH_TARGET="brain-via-dotenv"\n', "utf8");

	const env = {
		...process.env,
		HOME: fakeHome,
		USERPROFILE: fakeHome,
		FAKE_BRAIN_HOME: brainHome,
		PATH: "",
		AGENT_MEMORY_REMOTE_HOME: remoteHome,
		AGENT_MEMORY_DIR: memoryDir,
		PI_MEMORY_QMD_UPDATE: "off",
	};
	delete env.AGENT_MEMORY_SSH_TARGET;
	delete env.AGENT_MEMORY_REMOTE_SCRIPTS_DIR;

	const res = spawnSync(
		process.execPath,
		[path.join(macSrcDir, "setup-mac-hosts.mjs"), "install", "--ssh-bin", sshShimPath],
		{ env, cwd: envCwd, encoding: "utf8", timeout: 20_000 },
	);
	assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
	assert.match(res.stdout, /Auto-detecting Memory Brain scripts path on brain-via-dotenv/);

	const cfgJson = JSON.parse(fs.readFileSync(path.join(remoteHome, "config.json"), "utf8"));
	assert.equal(cfgJson.sshTarget, "brain-via-dotenv");
	assert.equal(cfgJson.remoteScriptsDir, brainScripts.replace(/\\/g, "/"));

	const agyMcp = JSON.parse(
		fs.readFileSync(path.join(fakeHome, ".gemini", "config", "plugins", "agent-memory", "mcp_config.json"), "utf8"),
	);
	assert.ok(agyMcp.mcpServers["agent-memory"].args.includes("brain-via-dotenv"));
	assert.match(
		agyMcp.mcpServers["agent-memory"].args.at(-1),
		new RegExp(brainScripts.replace(/\\/g, "/").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
	);
});

test("Pi agent-memory-ssh extension injects context, runs persistent MCP tools, and fails open offline", async () => {
	fs.mkdirSync(remoteHome, { recursive: true });
	fs.writeFileSync(
		path.join(remoteHome, "config.json"),
		JSON.stringify({
			sshBin: sshShimPath,
			sshTarget: "memory-brain",
			remoteScriptsDir: scriptsDir,
			connectTimeoutSec: 4,
		}),
		"utf8",
	);

	const prevEnv = {
		AGENT_MEMORY_REMOTE_HOME: process.env.AGENT_MEMORY_REMOTE_HOME,
		AGENT_MEMORY_DIR: process.env.AGENT_MEMORY_DIR,
		PI_MEMORY_QMD_UPDATE: process.env.PI_MEMORY_QMD_UPDATE,
		FAKE_SSH_OFFLINE: process.env.FAKE_SSH_OFFLINE,
	};
	process.env.AGENT_MEMORY_REMOTE_HOME = remoteHome;
	process.env.AGENT_MEMORY_DIR = memoryDir;
	process.env.PI_MEMORY_QMD_UPDATE = "off";

	const handlers = {};
	const tools = {};
	const fakePi = {
		on(event, fn) {
			handlers[event] = fn;
		},
		registerTool(tool) {
			tools[tool.name] = tool;
		},
	};

	const mod = await import(pathToFileURL(path.join(macDistDir, "agent-memory-ssh.ts")).href);
	mod.default(fakePi);
	assert.deepEqual(
		Object.keys(tools).sort(),
		[
			"memory_forget",
			"memory_read",
			"memory_restore",
			"memory_search",
			"memory_status",
			"memory_write",
			"scratchpad",
		],
	);

	const ctx = { sessionManager: { getSessionId: () => "mac-pi-session-42" } };
	try {
		// 1. Online startup injection
		const startPrompt = await handlers.before_agent_start({ systemPrompt: "BASE_PROMPT" });
		assert.match(startPrompt.systemPrompt, /BASE_PROMPT/);
		assert.match(startPrompt.systemPrompt, /## Memory/);
		assert.match(startPrompt.systemPrompt, /Mac SSH bridge works!/);

		// 2. Write + provenance stamp [p<hash7>] + read + scratchpad over persistent SSH MCP pipe
		const wRes = await tools.memory_write.execute(
			"c1",
			{ target: "long_term", content: "Mac local Pi wrote中文记忆!" },
			null,
			null,
			ctx,
		);
		assert.equal(wRes.isError, false, JSON.stringify(wRes));
		const diskMemory = fs.readFileSync(path.join(memoryDir, "MEMORY.md"), "utf8");
		assert.match(diskMemory, /\[p[0-9a-f]{7}\]/);
		assert.match(diskMemory, /Mac local Pi wrote中文记忆!/);

		const rRes = await tools.memory_read.execute("c2", { target: "long_term" }, null, null, ctx);
		assert.equal(rRes.isError, false);
		assert.match(rRes.content[0].text, /Mac local Pi wrote中文记忆!/);

		const spRes = await tools.scratchpad.execute("c3", { action: "add", text: "Test Mac Pi item" }, null, null, ctx);
		assert.equal(spRes.isError, false);
		assert.match(fs.readFileSync(path.join(memoryDir, "SCRATCHPAD.md"), "utf8"), /Test Mac Pi item/);

		// 3. Offline fail-open check + privacy-safe diagnostic logging to client.log
		await handlers.session_shutdown();
		process.env.FAKE_SSH_OFFLINE = "1";
		const offlinePrompt = await handlers.before_agent_start({ systemPrompt: "BASE_OFFLINE" });
		assert.equal(offlinePrompt, undefined, "Offline startup must fail open without throwing or altering prompt");
		const offlineTool = await tools.memory_status.execute("c4", {}, null, null, ctx);
		assert.equal(offlineTool.isError, true);
		assert.match(offlineTool.content[0].text, /unavailable over SSH/);

		const offlineWriteSecret = "SECRET_OFFLINE_WRITE_NEVER_IN_CLIENT_LOG";
		const offlineWrite = await tools.memory_write.execute(
			"c5",
			{ target: "long_term", content: offlineWriteSecret },
			null,
			null,
			ctx,
		);
		assert.equal(offlineWrite.isError, true);

		const clientLogPath = path.join(remoteHome, "client.log");
		assert.ok(fs.existsSync(clientLogPath), "Expected ~/.agent-memory-remote/client.log on SSH failures");
		const clientLogText = fs.readFileSync(clientLogPath, "utf8");
		assert.match(clientLogText, /session-start-snapshot/);
		assert.match(clientLogText, /tool-error tool=memory_status/);
		assert.match(clientLogText, /tool-error tool=memory_write/);
		assert.equal(clientLogText.includes(offlineWriteSecret), false, "client.log must never store memory content");
	} finally {
		await handlers.session_shutdown();
		for (const [k, v] of Object.entries(prevEnv)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
});
