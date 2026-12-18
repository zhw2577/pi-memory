import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const plugin = fileURLToPath(new URL("../dist/", import.meta.url));
let root;
let env;
let memory;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "codex memory $ test-"));
	memory = path.join(root, "memory");
	env = {
		...process.env,
		CODEX_MEMORY_DIR: memory,
		PI_MEMORY_DIR: path.join(root, "wrong-pi-dir"),
		PI_MEMORY_QMD_UPDATE: "off",
		CODEX_MEMORY_STATE_DIR: path.join(root, "jobs"),
		QMD_CONFIG_DIR: path.join(root, "qmd-config"),
		XDG_CACHE_HOME: path.join(root, "cache"),
		INDEX_PATH: path.join(root, "index.sqlite"),
		CODEX_THREAD_ID: "019-session-one",
	};
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function invoke(command, params = {}, extra = []) {
	const result = spawnSync(process.execPath, [path.join(plugin, "scripts", "memory.mjs"), command, ...extra], {
		input: JSON.stringify(params), encoding: "utf8", env, cwd: root, timeout: 15_000,
	});
	assert.ifError(result.error);
	assert.ok(result.stdout.trim(), result.stderr);
	return { ...result, json: JSON.parse(result.stdout) };
}

function hook(source = "startup", hookEnv = env) {
	return spawnSync(process.execPath, [path.join(plugin, "scripts", "session-start.mjs")], {
		input: JSON.stringify({ hook_event_name: "SessionStart", source, session_id: "real-hook-session", cwd: root }),
		encoding: "utf8", env: hookEnv, cwd: root, timeout: 5000,
	});
}

test("stdin preserves Chinese characters split across UTF-8 chunks", { timeout: 5000 }, async () => {
	const config = new URL("../src/config.ts", import.meta.url).href;
	const child = spawn(process.execPath, ["--input-type=module", "-e",
		`import {readInput} from ${JSON.stringify(config)}; console.error('READY'); console.log(JSON.stringify(await readInput()));`,
	], { env, stdio: ["pipe", "pipe", "pipe"] });
	const bytes = Buffer.from(JSON.stringify({ content: "记忆" }));
	const split = bytes.indexOf(Buffer.from("记")) + 1;
	let output = "";
	let sent = false;
	child.stdout.on("data", chunk => { output += chunk; });
	child.stderr.on("data", chunk => {
		if (sent || !chunk.toString().includes("READY")) return;
		sent = true;
		child.stdin.write(bytes.subarray(0, split));
		setTimeout(() => child.stdin.end(bytes.subarray(split)), 80);
	});
	const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
	assert.equal(code, 0);
	assert.equal(JSON.parse(output).content, "记忆");
});

test("original operations share Markdown, source stamps, scratchpad and recovery", () => {
	assert.equal(invoke("write", { target: "long_term", content: "fixture fact one" }).status, 0);
	const written = fs.readFileSync(path.join(memory, "MEMORY.md"), "utf8");
	assert.match(written, /\[c[0-9a-f]{7}\]/);
	assert.ok(!fs.existsSync(env.PI_MEMORY_DIR));
	assert.match(invoke("memory_read", { target: "long_term" }).json.content[0].text, /fixture fact one/);
	env.CODEX_THREAD_ID = "019-session-two";
	invoke("write", { target: "daily", content: "fixture daily" });
	const dailyFile = fs.readdirSync(path.join(memory, "daily"))[0];
	const daily = fs.readFileSync(path.join(memory, "daily", dailyFile), "utf8");
	assert.notEqual(daily.match(/\[(c[0-9a-f]{7})\]/)[1], written.match(/\[(c[0-9a-f]{7})\]/)[1]);
	invoke("scratchpad", { action: "add", text: "fixture todo" });
	invoke("scratchpad", { action: "done", text: "fixture todo" });
	assert.match(fs.readFileSync(path.join(memory, "SCRATCHPAD.md"), "utf8"), /- \[x\] fixture todo/);
	const removed = invoke("forget", { match: "fixture fact one" });
	assert.equal(removed.json.details.removed, 1);
	const id = removed.json.details.recoveryId;
	invoke("write", { target: "long_term", content: "later fact survives" });
	assert.equal(invoke("restore", { recoveryId: id }).json.details.restored, 1);
	invoke("restore", { recoveryId: id });
	const restored = fs.readFileSync(path.join(memory, "MEMORY.md"), "utf8");
	assert.equal(restored.split("fixture fact one").length, 2);
	assert.match(restored, /later fact survives/);
});

test("invalid enum, types, fields and dates fail before creating memory", () => {
	for (const [cmd, params] of [
		["write", { target: "unknown", content: "oops" }],
		["write", { target: "long_term", content: 12 }],
		["write", { target: "long_term", content: "oops", surprise: true }],
		["write", { target: "long_term" }],
		["read", { target: "daily", date: "../../outside" }],
		["read", { target: "daily", date: "2026-02-30" }],
		["restore", { recoveryId: "../../outside" }],
	]) {
		assert.notEqual(invoke(cmd, params).status, 0);
		assert.equal(fs.existsSync(memory), false);
	}
});

test("SessionStart is readonly and returns bounded context for every source", () => {
	assert.equal(hook().status, 0);
	assert.equal(fs.existsSync(memory), false);
	invoke("write", { target: "long_term", content: "# Long memory\n" + "记忆".repeat(12_000) });
	for (const source of ["startup", "resume", "clear", "compact", "fork"]) {
		const result = hook(source);
		assert.equal(result.status, 0, result.stderr);
		const output = JSON.parse(result.stdout).hookSpecificOutput;
		assert.equal(output.hookEventName, "SessionStart");
		assert.match(output.additionalContext, /Long memory/);
		assert.ok(output.additionalContext.length <= 17_000);
		assert.match(output.additionalContext, /historical/i);
	}
	fs.rmSync(path.join(memory, "MEMORY.md"));
	fs.mkdirSync(path.join(memory, "MEMORY.md"));
	const failed = hook();
	assert.notEqual(failed.status, 0);
	assert.match(failed.stderr, /MEMORY.md|EISDIR|read/i);
});

function fakeQmd({ mismatch = false, failUpdate = false, missing = false } = {}) {
	fs.mkdirSync(memory, { recursive: true });
	const db = new DatabaseSync(env.INDEX_PATH);
	db.exec("CREATE TABLE store_collections (name TEXT, path TEXT)");
	db.prepare("INSERT INTO store_collections VALUES (?, ?)").run("pi-memory", mismatch ? root : memory);
	db.close();
	env.CODEX_MEMORY_QMD_JS = path.join(root, "fake qmd.mjs");
	env.FAKE_QMD_LOG = path.join(root, "qmd-calls.txt");
	env.PI_MEMORY_QMD_UPDATE = "background";
	env.FAKE_FAIL_UPDATE = failUpdate ? "1" : "0";
	env.FAKE_MISSING = missing ? "1" : "0";
	fs.writeFileSync(env.CODEX_MEMORY_QMD_JS, `
import fs from 'node:fs';
const args=process.argv.slice(2); const ix=args.indexOf('--index'); if(ix>=0) args.splice(ix,2);
fs.appendFileSync(process.env.FAKE_QMD_LOG,JSON.stringify(args)+'\\n');
if(args[0]==='collection') console.log(JSON.stringify([{name:'pi-memory'}]));
else if(args[0]==='update') { await new Promise(r=>setTimeout(r,150)); if(process.env.FAKE_FAIL_UPDATE==='1') {console.error('fixture update failure'); process.exit(4);} }
else if(args[0]==='embed') { await new Promise(r=>setTimeout(r,150)); }
else { if(process.env.FAKE_MISSING==='1') console.error('need embeddings'); console.log(JSON.stringify([{path:'qmd://pi-memory/MEMORY.md',body:'fixture search result',score:1}])); }
`);
}

async function completed(job) {
	assert.equal(job.status, "handed_off");
	const end = Date.now() + 8000;
	while (Date.now() < end) {
		const state = JSON.parse(fs.readFileSync(job.statePath, "utf8"));
		if (["complete", "failed"].includes(state.status)) return state;
		await new Promise(r => setTimeout(r, 60));
	}
	assert.fail("worker did not finish after parent exited");
}

test("write worker survives parent exit and completes update before embed", async () => {
	fakeQmd();
	const result = invoke("write", { target: "long_term", content: "fixture indexed fact" });
	assert.equal(result.status, 0);
	assert.equal((await completed(result.json.indexUpdate)).status, "complete");
	const calls = fs.readFileSync(env.FAKE_QMD_LOG, "utf8").trim().split("\n").map(JSON.parse);
	const operations = calls.map(a => a[0]);
	assert.ok(operations.indexOf("embed") > operations.indexOf("update"));
});

test("update failure is recorded without embed or losing successful write", async () => {
	fakeQmd({ failUpdate: true });
	const result = invoke("write", { target: "long_term", content: "write survives failed update" });
	assert.equal(result.status, 0);
	const state = await completed(result.json.indexUpdate);
	assert.equal(state.status, "failed");
	assert.match(state.error, /fixture update failure/);
	assert.match(fs.readFileSync(path.join(memory, "MEMORY.md"), "utf8"), /write survives/);
	assert.ok(!fs.readFileSync(env.FAKE_QMD_LOG, "utf8").includes('["embed"'));
});

test("search and status self-heal hand off direct embedding", async () => {
	fakeQmd({ missing: true });
	for (const [command, params] of [["search", { query: "fixture", mode: "semantic" }], ["status", {}]]) {
		const result = invoke(command, params);
		assert.equal(result.status, 0, result.stdout);
		assert.equal((await completed(result.json.indexUpdate)).status, "complete");
	}
});

test("manual and off suppress update and self-healing workers", () => {
	fakeQmd({ missing: true });
	for (const mode of ["manual", "off"]) {
		env.PI_MEMORY_QMD_UPDATE = mode;
		assert.equal(invoke("write", { target: "daily", content: mode }).json.indexUpdate.status, mode);
		assert.equal(invoke("search", { query: "fixture", mode: "semantic" }).json.indexUpdate.status, mode);
	}
	assert.equal(fs.existsSync(env.CODEX_MEMORY_STATE_DIR), false);
});

test("mismatched collection refuses retrieval and background indexing", async () => {
	fakeQmd({ mismatch: true });
	const result = invoke("search", { query: "fixture" });
	assert.notEqual(result.status, 0);
	assert.match(JSON.stringify(result.json), /directory|path|mismatch/i);
	assert.ok(!fs.readFileSync(env.FAKE_QMD_LOG, "utf8").includes('["search"'));
});

test("handoff error is distinct from a committed write", () => {
	fakeQmd();
	fs.writeFileSync(env.CODEX_MEMORY_STATE_DIR, "blocks state directory");
	const result = invoke("write", { target: "long_term", content: "committed fact" });
	assert.equal(result.status, 0);
	assert.equal(result.json.indexUpdate.status, "failed");
	assert.match(fs.readFileSync(path.join(memory, "MEMORY.md"), "utf8"), /committed fact/);
});
