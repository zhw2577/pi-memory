import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	_clearUpdateTimer,
	_getUpdateTimer,
	_resetBaseDir,
	_setBaseDir,
	_setQmdAvailable,
	buildMemoryContext,
	detectSuspectedSecrets,
	ensureQmdEmbed,
	registerMemoryTools,
	scheduleQmdUpdate,
	setMemoryBackgroundHost,
	withMemoryWriteLock,
} from "../index.js";

let root: string;
const previousUpdateMode = process.env.PI_MEMORY_QMD_UPDATE;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-memory-core-"));
	_setBaseDir(path.join(root, "absent"));
	process.env.PI_MEMORY_QMD_UPDATE = "background";
});

afterEach(() => {
	setMemoryBackgroundHost(null);
	_clearUpdateTimer();
	_setQmdAvailable(false);
	_resetBaseDir();
	if (previousUpdateMode === undefined) delete process.env.PI_MEMORY_QMD_UPDATE;
	else process.env.PI_MEMORY_QMD_UPDATE = previousUpdateMode;
	fs.rmSync(root, { recursive: true, force: true });
});

test("registers the original seven tools without Pi lifecycle hooks", () => {
	const tools: string[] = [];
	registerMemoryTools({ registerTool: (tool: any) => tools.push(tool.name) } as any);
	expect(tools.sort()).toEqual([
		"memory_forget",
		"memory_read",
		"memory_restore",
		"memory_search",
		"memory_status",
		"memory_write",
		"scratchpad",
	]);
});

test("readonly context does not create an absent directory", () => {
	expect(buildMemoryContext("", { readOnly: true })).toBe("");
	expect(fs.existsSync(path.join(root, "absent"))).toBe(false);
});

test("readonly context reports unreadable files instead of treating them as empty", () => {
	fs.mkdirSync(path.join(root, "absent", "MEMORY.md"), { recursive: true });
	expect(() => buildMemoryContext("", { readOnly: true })).toThrow();
});

test("host intercepts both update and direct embed; manual/off suppress both", () => {
	let updates = 0;
	let embeds = 0;
	_setQmdAvailable(true);
	setMemoryBackgroundHost({
		scheduleUpdate: () => {
			updates++;
		},
		ensureEmbed: () => {
			embeds++;
			return true;
		},
	});
	scheduleQmdUpdate();
	expect(ensureQmdEmbed()).toBe(true);
	expect(_getUpdateTimer()).toBeNull();
	expect([updates, embeds]).toEqual([1, 1]);
	for (const mode of ["manual", "off"]) {
		process.env.PI_MEMORY_QMD_UPDATE = mode;
		scheduleQmdUpdate();
		expect(ensureQmdEmbed()).toBe(false);
	}
	expect([updates, embeds]).toEqual([1, 1]);
});

test("detectSuspectedSecrets catches real secret patterns without false-positiving prefix notes", () => {
	const pemHeader = ["-----BEGIN", "OPENSSH PRIVATE KEY-----"].join(" ");
	const ghPat = `ghp_${"A1b2C3d4E5f6".repeat(3)}`;
	const ghFinePat = `github_pat_${"Z9y8X7w6V5u4".repeat(2)}`;
	const skKey = `sk-proj-${"Q1w2E3r4T5y6U7i8".repeat(2)}`;
	const awsKey = `AKIA${"ABCD1234EFGH5678"}`;
	const slackTok = `xoxb-${"1234567890-abcdef"}`;

	expect(detectSuspectedSecrets(pemHeader)).toContain("private-key");
	expect(detectSuspectedSecrets(ghPat)).toContain("github-token");
	expect(detectSuspectedSecrets(ghFinePat)).toContain("github-token");
	expect(detectSuspectedSecrets(skKey)).toContain("openai-key");
	expect(detectSuspectedSecrets(awsKey)).toContain("aws-access-key");
	expect(detectSuspectedSecrets(slackTok)).toContain("slack-token");

	// Mentioning bare prefixes in engineering notes must NOT be blocked
	expect(detectSuspectedSecrets("已配置拦截 `github_pat_`、`ghp_` 与 `xoxb-` 前缀的写前校验")).toEqual([]);
});

test("memory_write and scratchpad reject suspected secrets without writing or echoing values", async () => {
	const dir = path.join(root, "secret-guard");
	_setBaseDir(dir);
	process.env.PI_MEMORY_QMD_UPDATE = "off";
	const tools: Record<string, any> = {};
	registerMemoryTools({ registerTool: (t: any) => (tools[t.name] = t) } as any);
	const ctx = { hasUI: false, sessionManager: { getSessionId: () => "sess1234" } };

	const fakeSecret = `ghp_${"SecretPayload987654".repeat(2)}`;
	const wRes = await tools.memory_write.execute(
		"c1",
		{ target: "long_term", content: `leak ${fakeSecret}` },
		null,
		null,
		ctx,
	);
	expect(wRes.isError).toBe(true);
	expect(wRes.content[0].text).not.toContain(fakeSecret);
	expect(fs.existsSync(path.join(dir, "MEMORY.md"))).toBe(false);

	const sRes = await tools.scratchpad.execute("c2", { action: "add", text: `todo ${fakeSecret}` }, null, null, ctx);
	expect(sRes.isError).toBe(true);
	expect(sRes.content[0].text).not.toContain(fakeSecret);
	expect(fs.existsSync(path.join(dir, "SCRATCHPAD.md"))).toBe(false);
});

test("withMemoryWriteLock serializes concurrent writes and safely reaps dead-pid stale locks", async () => {
	const dir = path.join(root, "locked-mem");
	_setBaseDir(dir);
	fs.mkdirSync(dir, { recursive: true });
	const lockPath = path.join(dir, ".memory-write.lock");

	// Seed a stale lock from a dead PID on the same host (>2s old)
	fs.writeFileSync(
		lockPath,
		JSON.stringify({ pid: 99999999, host: os.hostname(), token: "stale-tok", createdAt: Date.now() - 5_000 }),
		"utf-8",
	);
	const past = new Date(Date.now() - 5_000);
	fs.utimesSync(lockPath, past, past);

	const target = path.join(dir, "counter.txt");
	await Promise.all(
		Array.from({ length: 12 }, (_, idx) =>
			withMemoryWriteLock(() => {
				const prev = fs.existsSync(target) ? fs.readFileSync(target, "utf-8") : "";
				fs.writeFileSync(target, `${prev}line-${idx}\n`, "utf-8");
			}),
		),
	);

	const lines = fs.readFileSync(target, "utf-8").trim().split("\n");
	expect(lines).toHaveLength(12);
	expect(fs.existsSync(lockPath)).toBe(false);
});
