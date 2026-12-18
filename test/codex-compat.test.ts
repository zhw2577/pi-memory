import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

// Opt-in test against the actual installed Pi package, never its live data directory.
test.skipIf(!process.env.PI_MEMORY_COMPAT_SOURCE)(
	"installed Pi and Codex share writes, scratchpad and recovery",
	async () => {
		const source = process.env.PI_MEMORY_COMPAT_SOURCE as string;
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-pi-compat-"));
		// Pi normally supplies peer modules from its host. Snapshot only its source
		// under our ignored dev dependency tree so the standalone test can resolve peers.
		const snapshotDir = fs.mkdtempSync(path.resolve("node_modules", ".codex-compat-"));
		fs.copyFileSync(source, path.join(snapshotDir, "index.ts"));
		const prior = process.env.PI_MEMORY_QMD_UPDATE;
		process.env.PI_MEMORY_QMD_UPDATE = "off";
		const piModule = await import(pathToFileURL(path.join(snapshotDir, "index.ts")).href);
		piModule._setBaseDir(root);
		piModule._setQmdAvailable(false);
		const tools: Record<string, any> = {};
		piModule.default({
			on: () => {},
			registerTool: (tool: any) => {
				tools[tool.name] = tool;
			},
		});
		const ctx = { hasUI: false, sessionManager: { getSessionId: () => "pi123456789" } };
		const pi = (name: string, params: unknown) => tools[name].execute("fixture", params, undefined, undefined, ctx);
		const codex = (name: string, params: unknown) => {
			const result = spawnSync("node", [path.resolve("codex/dist/scripts/memory.mjs"), name], {
				input: JSON.stringify(params),
				encoding: "utf8",
				timeout: 5000,
				env: {
					...process.env,
					CODEX_MEMORY_DIR: root,
					PI_MEMORY_QMD_UPDATE: "off",
					CODEX_THREAD_ID: "compat-session",
				},
			});
			expect(result.status).toBe(0);
			return JSON.parse(result.stdout);
		};
		try {
			await pi("memory_write", { target: "long_term", content: "synthetic fact from installed Pi" });
			expect(codex("read", { target: "long_term" }).content[0].text).toContain("from installed Pi");
			codex("write", { target: "long_term", content: "synthetic fact from Codex" });
			expect((await pi("memory_read", { target: "long_term" })).content[0].text).toContain("from Codex");
			const codexRemoved = codex("forget", { match: "from installed Pi" });
			expect((await pi("memory_restore", { recoveryId: codexRemoved.details.recoveryId })).details.restored).toBe(1);
			const piRemoved = await pi("memory_forget", { match: "from Codex" });
			expect(codex("restore", { recoveryId: piRemoved.details.recoveryId }).details.restored).toBe(1);
			await pi("scratchpad", { action: "add", text: "shared fixture todo" });
			codex("scratchpad", { action: "done", text: "shared fixture todo" });
			expect((await pi("scratchpad", { action: "list" })).content[0].text).toContain("[x] shared fixture todo");
		} finally {
			piModule._resetBaseDir();
			piModule._clearUpdateTimer();
			if (prior === undefined) delete process.env.PI_MEMORY_QMD_UPDATE;
			else process.env.PI_MEMORY_QMD_UPDATE = prior;
			fs.rmSync(root, { recursive: true, force: true });
			fs.rmSync(snapshotDir, { recursive: true, force: true });
		}
	},
);
