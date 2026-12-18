import { type ExecFileOptions, execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildQmdEnv, resolveQmdJsPath, setMemoryQmdExecutor } from "../../index.js";
import { memoryDir } from "./config.js";

export function qmdIndexPath(): string {
	return (
		process.env.INDEX_PATH ||
		path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "qmd", "index.sqlite")
	);
}

function canonical(filePath: string): string {
	const resolved = fs.existsSync(filePath) ? fs.realpathSync.native(filePath) : path.resolve(filePath);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function assertCollectionPath(): void {
	const dbPath = qmdIndexPath();
	if (!fs.existsSync(dbPath)) throw new Error(`qmd index missing: ${dbPath}; configure pi-memory collection first`);
	const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
	try {
		db.exec("PRAGMA query_only=ON");
		const row = db.prepare("SELECT path FROM store_collections WHERE name = ?").get("pi-memory");
		if (!row || typeof row.path !== "string") throw new Error("qmd pi-memory collection is missing");
		if (canonical(row.path) !== canonical(memoryDir())) {
			throw new Error(`qmd collection path mismatch: ${row.path}; memory directory: ${memoryDir()}`);
		}
	} finally {
		db.close();
	}
}

export function qmdCommand(args: readonly string[]): { file: string; args: string[] } {
	const js = process.env.CODEX_MEMORY_QMD_JS || resolveQmdJsPath();
	// Explicit index prevents a project's .qmd config from silently replacing the shared store.
	const indexedArgs = ["--index", "index", ...args];
	return js ? { file: process.execPath, args: [js, ...indexedArgs] } : { file: "qmd", args: indexedArgs };
}

export function runQmd(
	args: readonly string[],
	options: ExecFileOptions = {},
): Promise<{ stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		try {
			if (["search", "vsearch", "query", "update", "embed", "cleanup"].includes(args[0])) assertCollectionPath();
			const command = qmdCommand(args);
			execFile(
				command.file,
				command.args,
				{
					maxBuffer: 8 * 1024 * 1024,
					timeout: 60_000,
					...options,
					windowsHide: true,
					env: buildQmdEnv(options.env || process.env),
					encoding: "utf8",
				},
				(error, stdout, stderr) => {
					if (error) {
						const stderrText = String(stderr).trim();
						if (stderrText) {
							reject(new Error(stderrText));
							return;
						}
						const execErr = error as NodeJS.ErrnoException & { signal?: string; killed?: boolean };
						const subcmd = args[0] || "command";
						const detail = execErr.killed
							? "timed out"
							: execErr.signal
								? `signal ${execErr.signal}`
								: execErr.code !== undefined
									? `code ${String(execErr.code)}`
									: "failed";
						reject(new Error(`qmd ${subcmd} ${detail}`));
					} else {
						resolve({ stdout: String(stdout), stderr: String(stderr) });
					}
				},
			);
		} catch (error) {
			reject(error);
		}
	});
}

export function installQmdExecutor(): void {
	setMemoryQmdExecutor(((_file: string, args: readonly string[], options: ExecFileOptions, callback: any) => {
		void runQmd(args, options).then(
			({ stdout, stderr }) => callback(null, stdout, stderr),
			(error) => callback(error, "", String(error.message)),
		);
	}) as typeof execFile);
}
