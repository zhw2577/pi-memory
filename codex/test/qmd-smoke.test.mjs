// Opt in with CODEX_MEMORY_QMD_SMOKE_JS=<installed qmd.js>. No real index is used.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("installed qmd indexes and searches synthetic Codex memory", { skip: !process.env.CODEX_MEMORY_QMD_SMOKE_JS, timeout: 30_000 }, () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex qmd smoke-"));
	const memory = path.join(root, "memory");
	fs.mkdirSync(memory);
	const env = { ...process.env, CODEX_MEMORY_DIR: memory, CODEX_MEMORY_QMD_JS: process.env.CODEX_MEMORY_QMD_SMOKE_JS,
		PI_MEMORY_QMD_UPDATE: "off", INDEX_PATH: path.join(root, "index.sqlite"),
		QMD_CONFIG_DIR: path.join(root, "config"), XDG_CACHE_HOME: path.join(root, "cache") };
	const cli = fileURLToPath(new URL("../dist/scripts/memory.mjs", import.meta.url));
	const run = (file, args, input) => {
		const result = spawnSync(file, args, { env, cwd: root, input, encoding: "utf8", timeout: 25_000 });
		assert.ifError(result.error);
		assert.equal(result.status, 0, result.stderr + result.stdout);
		return result.stdout;
	};
	try {
		run(process.execPath, [cli, "write"], JSON.stringify({ target: "long_term", content: "synthetic foxtrotquartz5917 fixture" }));
		run(process.execPath, [env.CODEX_MEMORY_QMD_JS, "--index", "index", "collection", "add", memory, "--name", "pi-memory"]);
		run(process.execPath, [env.CODEX_MEMORY_QMD_JS, "--index", "index", "update"]);
		const found = JSON.parse(run(process.execPath, [cli, "search"], JSON.stringify({ query: "foxtrotquartz5917", mode: "keyword" })));
		assert.ok(found.details.count > 0);
		assert.match(found.content[0].text, /foxtrotquartz5917/);
		assert.equal(fs.existsSync(env.INDEX_PATH), true);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
