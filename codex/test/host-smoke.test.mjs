// Real Codex process and a local fake model; no external model or credentials.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createServer } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const codex = process.env.CODEX_MEMORY_CODEX_EXE || "codex";
const pluginSource = fileURLToPath(new URL("../dist/", import.meta.url));

test("real Codex loads plugin context into the model request", { timeout: 35_000 }, async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex host smoke-"));
	const source = path.join(root, "plugins", "codex-memory");
	const home = path.join(root, "home");
	fs.mkdirSync(path.join(root, ".agents", "plugins"), { recursive: true });
	fs.mkdirSync(home);
	fs.cpSync(pluginSource, source, { recursive: true });
	fs.writeFileSync(path.join(root, ".agents", "plugins", "marketplace.json"), JSON.stringify({
		name: "memory-smoke", plugins: [{ name: "codex-memory", source: { source: "local", path: "./plugins/codex-memory" },
			policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" }, category: "Productivity" }],
	}));
	const env = { ...process.env, CODEX_HOME: home, CODEX_MEMORY_DIR: path.join(root, "memory"), PI_MEMORY_QMD_UPDATE: "off" };
	let server;
	let modelServer;
	try {
		for (const args of [["plugin", "marketplace", "add", root, "--json"], ["plugin", "add", "codex-memory@memory-smoke", "--json"]]) {
			const result = spawnSync(codex, args, { env, cwd: root, encoding: "utf8", timeout: 15_000 });
			assert.ifError(result.error);
			assert.equal(result.status, 0, result.stderr);
		}
		let captured;
		const modelRequest = new Promise(resolve => { captured = resolve; });
		modelServer = createServer(async (request, response) => {
			let body = "";
			for await (const chunk of request) body += chunk;
			captured(body);
			response.writeHead(200, { "content-type": "text/event-stream" });
			const message = { type: "message", id: "msg_smoke", status: "completed", role: "assistant", content: [{ type: "output_text", text: "OK", annotations: [] }] };
			const event = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
			event("response.created", { response: { id: "resp_smoke", status: "in_progress", output: [] } });
			event("response.output_item.added", { output_index: 0, item: message });
			event("response.output_text.delta", { item_id: message.id, output_index: 0, content_index: 0, delta: "OK" });
			event("response.output_item.done", { output_index: 0, item: message });
			event("response.completed", { response: { id: "resp_smoke", status: "completed", output: [message], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
			response.end();
		});
		await new Promise(resolve => modelServer.listen(0, "127.0.0.1", resolve));
		const port = modelServer.address().port;
		const configFile = path.join(home, "config.toml");
		const savedConfig = fs.readFileSync(configFile, "utf8");
		fs.writeFileSync(configFile, `model = "memory-smoke"\nmodel_provider = "memory-smoke"\n${savedConfig}\n[model_providers.memory-smoke]\nname = "Memory Smoke"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nrequest_max_retries = 0\nstream_max_retries = 0\n`);
		const pending = new Map();
		const hookDiagnostics = [];
		server = spawn(codex, ["app-server", "--stdio", "--enable", "hooks"], { env, cwd: root, stdio: ["pipe", "pipe", "pipe"] });
		let hostErrors = "";
		server.stderr.on("data", chunk => { hostErrors += chunk; });
		let id = 0;
		createInterface({ input: server.stdout }).on("line", line => {
			let value;
			try { value = JSON.parse(line); } catch { return; }
			if (value.method && /hook|error/i.test(value.method)) hookDiagnostics.push(value);
			pending.get(value.id)?.(value);
		});
		const request = (method, params) => new Promise((resolve, reject) => {
			const key = ++id;
			const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 10_000);
			pending.set(key, value => { clearTimeout(timer); pending.delete(key); value.error ? reject(new Error(JSON.stringify(value.error))) : resolve(value.result); });
			server.stdin.write(JSON.stringify({ id: key, method, params }) + "\n");
		});
		await request("initialize", { clientInfo: { name: "memory-smoke", version: "0.1" }, capabilities: { experimentalApi: true } });
		server.stdin.write('{"method":"initialized"}\n');
		const plugin = (await request("plugin/read", {
			pluginName: "codex-memory", marketplacePath: path.join(root, ".agents", "plugins", "marketplace.json"),
		})).plugin;
		assert.equal(plugin.summary.enabled, true);
		assert.ok(plugin.skills.some(skill => skill.name.endsWith(":memory")));
		assert.ok(plugin.hooks.some(hook => hook.eventName === "sessionStart"), "installed plugin must actually expose SessionStart to Codex");
		const thread = (await request("thread/start", { cwd: root, ephemeral: true })).thread;
		const loaded = await request("hooks/list", { threadId: thread.id });
		const installedHook = loaded.data.flatMap(entry => entry.hooks).find(hook => hook.pluginId === "codex-memory@memory-smoke");
		assert.ok(installedHook);
		const cached = path.join(home, "plugins", "cache", "memory-smoke", "codex-memory", "0.1.0");
		const write = spawnSync(process.execPath, [path.join(cached, "scripts", "memory.mjs"), "write"], {
			env, cwd: root, input: JSON.stringify({ target: "long_term", content: "synthetic cached plugin fixture" }), encoding: "utf8", timeout: 5000,
		});
		assert.equal(write.status, 0, write.stderr);
		const hook = spawnSync(process.execPath, [path.join(cached, "scripts", "session-start.mjs")], {
			env, cwd: root, input: JSON.stringify({ hook_event_name: "SessionStart", source: "startup", session_id: "fixture" }), encoding: "utf8", timeout: 5000,
		});
		assert.equal(hook.status, 0, hook.stderr);
		assert.match(JSON.parse(hook.stdout).hookSpecificOutput.additionalContext, /synthetic cached plugin fixture/);
		// Trust only our synthetic plugin in this disposable home through Codex's config API.
		await request("config/value/write", { keyPath: `hooks.state."${installedHook.key}"`, value: { enabled: true, trusted_hash: installedHook.currentHash }, mergeStrategy: "upsert" });
		const fresh = (await request("thread/start", { cwd: root, ephemeral: true })).thread;
		const trusted = await request("hooks/list", { threadId: fresh.id });
		assert.equal(trusted.data.flatMap(entry => entry.hooks).find(hook => hook.key === installedHook.key)?.trustStatus, "trusted");
		await request("turn/start", { threadId: fresh.id, input: [{ type: "text", text: "Reply only OK. Do not use tools." }] });
		let modelTimeout;
		try {
			const body = await Promise.race([modelRequest, new Promise((_, reject) => { modelTimeout = setTimeout(() => reject(new Error("No local model request")), 15_000); })]);
			assert.ok(body.includes("synthetic cached plugin fixture"), `SessionStart context missing from model request: ${JSON.stringify(hookDiagnostics)}; stderr: ${hostErrors.slice(-3000)}`);
		} finally { clearTimeout(modelTimeout); }
	} finally {
		if (server) {
			const exited = new Promise(resolve => server.once("exit", resolve));
			server.kill();
			await exited;
		}
		if (modelServer) { modelServer.closeAllConnections(); await new Promise(resolve => modelServer.close(resolve)); }
		if (process.env.CODEX_MEMORY_SMOKE_KEEP) console.log(`Synthetic smoke artifacts: ${root}`);
		else fs.rmSync(root, { recursive: true, force: true });
	}
});
