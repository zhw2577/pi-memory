import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const codexDist = fileURLToPath(new URL("../dist/", import.meta.url));
const agyDist = fileURLToPath(new URL("../../agy/dist/", import.meta.url));

let root;
let memory;
let env;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-mcp-test-"));
	memory = path.join(root, "memory");
	env = {
		...process.env,
		CODEX_MEMORY_DIR: memory,
		PI_MEMORY_QMD_UPDATE: "off",
		QMD_CONFIG_DIR: path.join(root, "qmd-config"),
		XDG_CACHE_HOME: path.join(root, "cache"),
		INDEX_PATH: path.join(root, "index.sqlite"),
		CODEX_THREAD_ID: "thread-mcp-001",
	};
	delete env.CODEX_MEMORY_STATE_DIR;
	delete env.AGENT_MEMORY_STATE_DIR;
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

function startMcp(extraArgs = ["--harness", "agy"], customEnv = env, framing = "ndjson") {
	const child = spawn(process.execPath, [path.join(codexDist, "scripts", "memory-mcp.mjs"), ...extraArgs], {
		env: customEnv,
		cwd: root,
		stdio: ["pipe", "pipe", "pipe"],
	});
	let buf = Buffer.alloc(0);
	const waiters = [];
	const messages = [];

	function pushMessage(msg) {
		if (waiters.length > 0) waiters.shift()(msg);
		else messages.push(msg);
	}

	child.stdout.on("data", (chunk) => {
		buf = Buffer.concat([buf, Buffer.from(chunk)]);
		while (buf.length > 0) {
			if (buf.subarray(0, 15).toString("ascii").toLowerCase().startsWith("content-length:")) {
				const headerEnd = buf.indexOf("\r\n\r\n");
				if (headerEnd < 0) break;
				const header = buf.subarray(0, headerEnd).toString("ascii");
				const match = header.match(/content-length:\s*(\d+)/i);
				const len = Number(match[1]);
				const total = headerEnd + 4 + len;
				if (buf.length < total) break;
				const body = buf.subarray(headerEnd + 4, total).toString("utf8");
				buf = buf.subarray(total);
				pushMessage(JSON.parse(body));
			} else {
				const nl = buf.indexOf(0x0a);
				if (nl < 0) break;
				const line = buf.subarray(0, nl).toString("utf8").replace(/\r$/, "");
				buf = buf.subarray(nl + 1);
				if (line.trim()) pushMessage(JSON.parse(line));
			}
		}
	});

	return {
		child,
		send(obj) {
			const payload = Buffer.from(JSON.stringify(obj), "utf8");
			if (framing === "content-length") {
				child.stdin.write(`Content-Length: ${payload.length}\r\n\r\n`);
				child.stdin.write(payload);
			} else {
				child.stdin.write(payload);
				child.stdin.write("\n");
			}
		},
		sendRawChunked(obj, splitByteOffset) {
			const payload =
				framing === "content-length"
					? Buffer.concat([
							Buffer.from(`Content-Length: ${Buffer.byteLength(JSON.stringify(obj), "utf8")}\r\n\r\n`, "utf8"),
							Buffer.from(JSON.stringify(obj), "utf8"),
						])
					: Buffer.from(`${JSON.stringify(obj)}\n`, "utf8");
			child.stdin.write(payload.subarray(0, splitByteOffset));
			setTimeout(() => child.stdin.write(payload.subarray(splitByteOffset)), 30);
		},
		next(timeoutMs = 8_000) {
			if (messages.length > 0) return Promise.resolve(messages.shift());
			if (child.exitCode !== null) return Promise.reject(new Error(`MCP exited early (${child.exitCode})`));
			return new Promise((resolve, reject) => {
				const onExit = (code) => {
					clearTimeout(t);
					reject(new Error(`MCP exited before response (${code})`));
				};
				const t = setTimeout(() => {
					child.off("exit", onExit);
					reject(new Error("MCP response timeout"));
				}, timeoutMs);
				child.once("exit", onExit);
				waiters.push((msg) => {
					clearTimeout(t);
					child.off("exit", onExit);
					resolve(msg);
				});
			});
		},
		async close() {
			child.stdin.end();
			if (child.exitCode === null && child.signalCode === null) {
				await new Promise((resolve) => child.once("exit", resolve));
			}
		},
	};
}

test("MCP stdio handles id:0, Codex _meta ping, omitted arguments, pure CallToolResult, and harness stamps", async () => {
	const mcp = startMcp(["--harness", "agy"]);
	try {
		// 1. initialize with id: 0 (falsy ID check!) and _meta
		mcp.send({
			jsonrpc: "2.0",
			id: 0,
			method: "initialize",
			params: {
				protocolVersion: "2025-03-26",
				capabilities: {},
				clientInfo: { name: "agy-test", version: "1.5.26" },
				_meta: { progressToken: "init-0" },
			},
		});
		const initRes = await mcp.next();
		assert.equal(initRes.id, 0);
		assert.equal(initRes.result.protocolVersion, "2025-03-26");

		// 2. initialized notification (including Go-style params: null, never replies!) + Codex ping with _meta
		mcp.send({ jsonrpc: "2.0", method: "notifications/initialized", params: null });
		mcp.send({ jsonrpc: "2.0", id: 1, method: "ping", params: { _meta: { progressToken: "hb-1" } } });
		const pingRes = await mcp.next();
		assert.equal(pingRes.id, 1);
		assert.deepEqual(pingRes.result, {});
		mcp.send({ jsonrpc: "2.0", id: 101, method: "ping", params: null });
		const nullPingRes = await mcp.next();
		assert.equal(nullPingRes.id, 101);

		// 3. tools/list returns all 7 tools with JSON Schema inputSchema
		mcp.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: null } });
		const listRes = await mcp.next();
		const names = listRes.result.tools.map((t) => t.name).sort();
		assert.deepEqual(names, [
			"memory_forget",
			"memory_read",
			"memory_restore",
			"memory_search",
			"memory_status",
			"memory_write",
			"scratchpad",
		]);

		// 4. zero-arg tool call omitting `arguments` AND passing Go-style `arguments: null`
		mcp.send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "memory_status" } });
		const statusRes = await mcp.next();
		assert.equal(statusRes.id, 3);
		assert.ok(!("details" in statusRes.result), "CallToolResult must not expose non-standard top-level details");
		assert.match(statusRes.result.content[0].text, /Memory status/);
		mcp.send({ jsonrpc: "2.0", id: 301, method: "tools/call", params: { name: "memory_status", arguments: null, _meta: null } });
		const nullArgStatusRes = await mcp.next();
		assert.equal(nullArgStatusRes.id, 301);
		assert.ok(!nullArgStatusRes.result.isError);

		// 5. write with split multi-byte UTF-8 Chinese characters & verify agy source stamp [a...]
		const writeReq = {
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: {
				name: "memory_write",
				arguments: { target: "long_term", content: "跨端共享记忆测试条目" },
			},
		};
		const rawBytes = Buffer.from(`${JSON.stringify(writeReq)}\n`, "utf8");
		const splitIdx = rawBytes.indexOf(Buffer.from("记")) + 1;
		mcp.sendRawChunked(writeReq, splitIdx);
		const writeRes = await mcp.next();
		assert.equal(writeRes.id, 4);
		assert.ok(!writeRes.result.isError);
		assert.ok(!("details" in writeRes.result));

		const diskText = fs.readFileSync(path.join(memory, "MEMORY.md"), "utf8");
		assert.match(diskText, /跨端共享记忆测试条目/);
		assert.match(diskText, /\[a[0-9a-f]{7}|aunknown\]/);

		// 6. secret rejection over MCP returns CallToolResult isError: true without echoing secret
		const fakePat = `ghp_${"SecretTokenValue1234".repeat(2)}`;
		mcp.send({
			jsonrpc: "2.0",
			id: 5,
			method: "tools/call",
			params: { name: "memory_write", arguments: { target: "daily", content: fakePat } },
		});
		const secRes = await mcp.next();
		assert.equal(secRes.result.isError, true);
		assert.ok(!secRes.result.content[0].text.includes(fakePat));
	} finally {
		await mcp.close();
	}
});

test("MCP stdio also supports Content-Length framing with multi-byte UTF-8", async () => {
	const mcp = startMcp(["--harness", "codex"], env, "content-length");
	try {
		mcp.send({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: "2024-11-05",
				capabilities: {},
				clientInfo: { name: "cl-client", version: "1.0.0" },
			},
		});
		const initRes = await mcp.next();
		assert.equal(initRes.id, 1);
		mcp.send({ jsonrpc: "2.0", method: "notifications/initialized" });
		mcp.send({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "memory_write", arguments: { target: "daily", content: "字节帧中文校验" } },
		});
		const wRes = await mcp.next();
		assert.equal(wRes.id, 2);
		assert.ok(!wRes.result.isError);
		const dailyFiles = fs.readdirSync(path.join(memory, "daily"));
		assert.match(fs.readFileSync(path.join(memory, "daily", dailyFiles[0]), "utf8"), /字节帧中文校验/);
	} finally {
		await mcp.close();
	}
});

test("memory.mjs supports --input-file without shell stdin piping", () => {
	const inputFile = path.join(root, "payload.json");
	fs.writeFileSync(inputFile, JSON.stringify({ target: "long_term", content: "文件参数写入中文成功" }), "utf8");
	const res = spawnSync(
		process.execPath,
		[path.join(codexDist, "scripts", "memory.mjs"), "write", "--input-file", inputFile, "--harness", "agy"],
		{ env, cwd: root, encoding: "utf8", timeout: 10_000 },
	);
	assert.equal(res.status, 0, res.stderr);
	const disk = fs.readFileSync(path.join(memory, "MEMORY.md"), "utf8");
	assert.match(disk, /文件参数写入中文成功/);
	assert.match(disk, /\[a[0-9a-f]{7}|aunknown\]/);
});

test("Antigravity plugin bundle adheres to flat hooks.json, eager tools schema, and Fail-open SessionStart", () => {
	const hooksJson = JSON.parse(fs.readFileSync(path.join(agyDist, "hooks.json"), "utf8"));
	assert.ok(!("hooks" in hooksJson), "Antigravity hooks.json top-level must be named hook group, not 'hooks'");
	assert.ok(Array.isArray(hooksJson["agent-memory"]?.SessionStart));
	const handler = hooksJson["agent-memory"].SessionStart[0];
	assert.equal(handler.type, "command");
	assert.ok(!("matcher" in handler), "Antigravity SessionStart must be flat without matcher wrapper");

	const mcpJson = JSON.parse(fs.readFileSync(path.join(agyDist, "mcp_config.json"), "utf8"));
	const srv = mcpJson.mcpServers["agent-memory"];
	assert.equal(srv.tools.memory_search.eager, true);
	assert.equal(srv.tools.memory_write.eager, true);

	// Normal startup context injection
	fs.mkdirSync(memory, { recursive: true });
	fs.writeFileSync(path.join(memory, "MEMORY.md"), "# Durable\nAntigravity memory bridge active", "utf8");
	const okRun = spawnSync(process.execPath, [path.join(agyDist, "scripts", "session-start.mjs"), "--format", "agy"], {
		input: JSON.stringify({ hookEventName: "SessionStart", conversationId: "conv-1", workspacePaths: [root], cwd: root }),
		encoding: "utf8",
		env,
		cwd: agyDist,
		timeout: 5_000,
	});
	assert.equal(okRun.status, 0, okRun.stderr);
	const parsed = JSON.parse(okRun.stdout);
	const injected = parsed.injectSteps[0].systemMessage.systemMessage;
	assert.match(injected, /Antigravity memory bridge active/);
	assert.ok(injected.length <= 17_000);

	// Fail-open when MEMORY.md is broken (EISDIR): exits 0 with {} instead of blocking session start!
	fs.rmSync(path.join(memory, "MEMORY.md"));
	fs.mkdirSync(path.join(memory, "MEMORY.md"));
	const brokenRun = spawnSync(
		process.execPath,
		[path.join(agyDist, "scripts", "session-start.mjs"), "--format", "agy"],
		{
			input: "{malformed-or-eisdir",
			encoding: "utf8",
			env,
			cwd: agyDist,
			timeout: 5_000,
		},
	);
	assert.equal(brokenRun.status, 0);
	assert.deepEqual(JSON.parse(brokenRun.stdout), {});
});

test("multi-process concurrent writes share .index-state across differing PLUGIN_DATA, preserve all writes, coalesce worker, and run 24h cleanup once", async () => {
	fs.mkdirSync(memory, { recursive: true });
	const db = new DatabaseSync(env.INDEX_PATH);
	db.exec("CREATE TABLE store_collections (name TEXT, path TEXT)");
	db.prepare("INSERT INTO store_collections VALUES (?, ?)").run("pi-memory", memory);
	db.close();

	const qmdLog = path.join(root, "qmd-log.jsonl");
	const fakeQmdPath = path.join(root, "fake-qmd.mjs");
	fs.writeFileSync(
		fakeQmdPath,
		`
import fs from "node:fs";
const args = process.argv.slice(2);
const ix = args.indexOf("--index");
if (ix >= 0) args.splice(ix, 2);
fs.appendFileSync(process.env.FAKE_QMD_LOG, JSON.stringify({ op: args[0], pid: process.pid, ts: Date.now() }) + "\\n");
if (args[0] === "collection") console.log(JSON.stringify([{ name: "pi-memory" }]));
else if (args[0] === "update" || args[0] === "embed" || args[0] === "cleanup") {
  await new Promise((r) => setTimeout(r, 180));
} else {
  console.log(JSON.stringify([]));
}
`,
		"utf8",
	);

	// Fire 6 concurrent child processes with DIFFERENT PLUGIN_DATA values (simulating Codex + Antigravity + subagents)
	const procs = Array.from({ length: 6 }, (_, i) => {
		const childEnv = {
			...env,
			PI_MEMORY_QMD_UPDATE: "background",
			CODEX_MEMORY_QMD_JS: fakeQmdPath,
			FAKE_QMD_LOG: qmdLog,
			PLUGIN_DATA: path.join(root, `isolated-plugin-data-${i}`),
		};
		return new Promise((resolve, reject) => {
			const child = spawn(
				process.execPath,
				[path.join(codexDist, "scripts", "memory.mjs"), "write", "--harness", i % 2 === 0 ? "codex" : "agy"],
				{ env: childEnv, cwd: root, stdio: ["pipe", "pipe", "pipe"] },
			);
			let out = "";
			let err = "";
			child.stdout.on("data", (c) => (out += c));
			child.stderr.on("data", (c) => (err += c));
			child.on("error", reject);
			child.on("exit", (code) => resolve({ code, out, err, index: i }));
			child.stdin.end(JSON.stringify({ target: "long_term", content: `concurrent-entry-${i}` }));
		});
	});

	const results = await Promise.all(procs);
	for (const r of results) {
		assert.equal(r.code, 0, r.err);
	}

	// 1. Every single concurrent entry must survive in MEMORY.md (no lost updates!)
	const finalMem = fs.readFileSync(path.join(memory, "MEMORY.md"), "utf8");
	for (let i = 0; i < 6; i++) {
		assert.match(finalMem, new RegExp(`concurrent-entry-${i}\\b`));
	}

	// 2. Every single job statePath must live in <memory>/.index-state and reach "complete"!
	const sharedStateDir = path.join(memory, ".index-state");
	for (const r of results) {
		const json = JSON.parse(r.out);
		assert.equal(json.indexUpdate.status, "handed_off");
		assert.ok(json.indexUpdate.statePath.startsWith(sharedStateDir));
		const deadline = Date.now() + 10_000;
		let finalState;
		while (Date.now() < deadline) {
			finalState = JSON.parse(fs.readFileSync(json.indexUpdate.statePath, "utf8"));
			if (["complete", "failed"].includes(finalState.status)) break;
			await new Promise((res) => setTimeout(res, 60));
		}
		assert.equal(finalState?.status, "complete", JSON.stringify(finalState));
	}

	// 3. Coalescing & 24h cleanup check: cleanup ran exactly ONCE, and embed ran far fewer than 6 times!
	const events = fs
		.readFileSync(qmdLog, "utf8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l));
	const cleanups = events.filter((e) => e.op === "cleanup");
	const embeds = events.filter((e) => e.op === "embed");
	assert.equal(cleanups.length, 1, `Expected 1 cleanup within 24h cooldown, got ${cleanups.length}`);
	assert.ok(embeds.length >= 1 && embeds.length <= 3, `Expected coalesced embeds (<=3), got ${embeds.length}`);

	// Wait briefly for the detached worker process to release its log handle & worker.lock before afterEach cleanup.
	const lockPath = path.join(sharedStateDir, "worker.lock");
	const lockDeadline = Date.now() + 2_000;
	while (fs.existsSync(lockPath) && Date.now() < lockDeadline) {
		await new Promise((res) => setTimeout(res, 40));
	}
});

test("memory-mcp logs mcp_init, tool_call, rpc_error without sensitive content and rotates at AGENT_MEMORY_LOG_MAX_BYTES", async () => {
	const logEnv = { ...env, AGENT_MEMORY_LOG_MAX_BYTES: "300" };
	const mcp = startMcp(["--harness", "agy"], logEnv);
	const secretPayload = "SENSITIVE_MEMORY_PAYLOAD_NEVER_IN_MCP_LOG";
	try {
		mcp.send({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "log-test", version: "1.0" } },
		});
		await mcp.next();
		mcp.send({ jsonrpc: "2.0", method: "notifications/initialized" });

		mcp.send({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "memory_write", arguments: { target: "long_term", content: secretPayload } },
		});
		assert.equal((await mcp.next()).result.isError, undefined);

		mcp.send({
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "memory_read", arguments: { target: "daily", date: "bad-date" } },
		});
		assert.equal((await mcp.next()).result.isError, true);

		// Trigger JSON parse error -> rpc_error (total 4 events across 1 rotation at 300 bytes)
		mcp.child.stdin.write("{invalid-json\n");
		const rpcErr = await mcp.next();
		assert.equal(rpcErr.error.code, -32700);
	} finally {
		await mcp.close();
	}

	const stateDirPath = path.join(memory, ".index-state");
	const logPath = path.join(stateDirPath, "mcp.jsonl");
	const backupPath = path.join(stateDirPath, "mcp.jsonl.1");
	assert.ok(fs.existsSync(logPath), "Expected mcp.jsonl to exist");
	assert.ok(fs.existsSync(backupPath), "Expected rotation to mcp.jsonl.1 when exceeding 300 bytes");

	const combinedRaw = [backupPath, logPath].map((p) => fs.readFileSync(p, "utf8")).join("\n");
	assert.equal(combinedRaw.includes(secretPayload), false, "Audit log must never record raw memory content");

	const records = combinedRaw
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean)
		.map((l) => JSON.parse(l));
	const events = new Set(records.map((r) => r.event));
	assert.ok(events.has("mcp_init"), "Missing mcp_init audit event");
	assert.ok(events.has("tool_call"), "Missing tool_call audit event");
	assert.ok(events.has("rpc_error"), "Missing rpc_error audit event");

	const writeRecord = records.find((r) => r.event === "tool_call" && r.tool === "memory_write");
	assert.equal(writeRecord?.ok, true);
	assert.equal(writeRecord?.harness, "agy");
	assert.equal(writeRecord?.meta?.target, "long_term");
	assert.equal(typeof writeRecord?.durationMs, "number");
});

test("memory-mcp search failure with empty stderr never leaks raw query into mcp.jsonl", async () => {
	fs.mkdirSync(memory, { recursive: true });
	const db = new DatabaseSync(env.INDEX_PATH);
	db.exec("CREATE TABLE store_collections (name TEXT, path TEXT)");
	db.prepare("INSERT INTO store_collections VALUES (?, ?)").run("pi-memory", memory);
	db.close();

	const silentFailQmd = path.join(root, "silent-fail-qmd.mjs");
	fs.writeFileSync(
		silentFailQmd,
		`
const args = process.argv.slice(2);
const ix = args.indexOf("--index");
if (ix >= 0) args.splice(ix, 2);
if (args[0] === "collection") console.log(JSON.stringify([{ name: "pi-memory" }]));
else process.exit(7);
`,
		"utf8",
	);

	const searchEnv = { ...env, CODEX_MEMORY_QMD_JS: silentFailQmd };
	const mcp = startMcp(["--harness", "agy"], searchEnv);
	const secretQuery = "SECRET_SEARCH_QUERY_SHOULD_NOT_LEAK_TO_AUDIT_LOG";
	try {
		mcp.send({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "q-test", version: "1.0" } },
		});
		await mcp.next();
		mcp.send({ jsonrpc: "2.0", method: "notifications/initialized" });
		mcp.send({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "memory_search", arguments: { query: secretQuery, mode: "keyword" } },
		});
		const res = await mcp.next();
		assert.equal(res.result.isError, true);
	} finally {
		await mcp.close();
	}

	const logText = fs.readFileSync(path.join(memory, ".index-state", "mcp.jsonl"), "utf8");
	assert.equal(logText.includes(secretQuery), false, "Failed memory_search must never leak raw query into mcp.jsonl");
	assert.match(logText, /"tool":"memory_search"/);
});

test("index-worker prunes aged UUID job files during maintenance while keeping mcp.jsonl and last-cleanup.json", async () => {
	fs.mkdirSync(memory, { recursive: true });
	const stateDirPath = path.join(memory, ".index-state");
	fs.mkdirSync(stateDirPath, { recursive: true });

	const db = new DatabaseSync(env.INDEX_PATH);
	db.exec("CREATE TABLE store_collections (name TEXT, path TEXT)");
	db.prepare("INSERT INTO store_collections VALUES (?, ?)").run("pi-memory", memory);
	db.close();

	const fakeQmdPath = path.join(root, "fake-qmd-prune.mjs");
	fs.writeFileSync(
		fakeQmdPath,
		`
const args = process.argv.slice(2);
const ix = args.indexOf("--index");
if (ix >= 0) args.splice(ix, 2);
if (args[0] === "collection") console.log(JSON.stringify([{ name: "pi-memory" }]));
else if (args[0] !== "update" && args[0] !== "embed" && args[0] !== "cleanup") console.log(JSON.stringify([]));
`,
		"utf8",
	);

	// Seed 2 synthetic UUID job pairs + a non-UUID file that must be preserved
	const staleFiles = [randomUUID(), randomUUID()].flatMap((id) => [
		path.join(stateDirPath, `${id}.json`),
		path.join(stateDirPath, `${id}.log`),
	]);
	for (const f of staleFiles) fs.writeFileSync(f, "{}\n", "utf8");
	const nonUuidKeep = path.join(stateDirPath, "custom-keep.txt");
	fs.writeFileSync(nonUuidKeep, "keep me\n", "utf8");

	const pruneEnv = {
		...env,
		PI_MEMORY_QMD_UPDATE: "background",
		CODEX_MEMORY_QMD_JS: fakeQmdPath,
		AGENT_MEMORY_CLEANUP_INTERVAL_MS: "1",
		AGENT_MEMORY_JOB_RETENTION_MS: "0",
	};

	const res = spawnSync(
		process.execPath,
		[path.join(codexDist, "scripts", "memory.mjs"), "write", "--harness", "codex"],
		{ input: JSON.stringify({ target: "long_term", content: "trigger maintenance pruning" }), env: pruneEnv, cwd: root, encoding: "utf8", timeout: 10_000 },
	);
	assert.equal(res.status, 0, res.stderr);
	const out = JSON.parse(res.stdout);
	assert.equal(out.indexUpdate.status, "handed_off");

	const deadline = Date.now() + 10_000;
	let finalState;
	while (Date.now() < deadline) {
		finalState = JSON.parse(fs.readFileSync(out.indexUpdate.statePath, "utf8"));
		if (["complete", "failed"].includes(finalState.status)) break;
		await new Promise((r) => setTimeout(r, 50));
	}
	assert.equal(finalState?.status, "complete", JSON.stringify(finalState));

	for (const f of staleFiles) {
		assert.equal(fs.existsSync(f), false, `Expected stale UUID job file ${f} to be pruned`);
	}
	assert.equal(fs.existsSync(path.join(stateDirPath, "last-cleanup.json")), true);
	assert.equal(fs.existsSync(nonUuidKeep), true);

	const mcpLogPath = path.join(stateDirPath, "mcp.jsonl");
	assert.equal(fs.existsSync(mcpLogPath), true);
	const maintRecords = fs
		.readFileSync(mcpLogPath, "utf8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l))
		.filter((r) => r.event === "index_maintenance");
	assert.equal(maintRecords.length >= 1, true);
	assert.equal(maintRecords[0].ok, true);
	assert.ok(maintRecords[0].meta.prunedJobFiles >= 4, `Expected >=4 pruned files, got ${maintRecords[0].meta.prunedJobFiles}`);
});
