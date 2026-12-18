import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { memoryDir, stateDir } from "./config.js";

export interface IndexJob {
	id: string;
	status: string;
	memoryDir: string;
	update: boolean;
	createdAt: string;
	error?: string;
	finishedAt?: string;
}

const JOB_SYNC_WAIT = new Int32Array(new SharedArrayBuffer(4));

export function saveJob(statePath: string, job: IndexJob): void {
	const tmp = `${statePath}.${process.pid}.${randomUUID()}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(job)}\n`, { mode: 0o600 });
	let lastErr: unknown;
	for (let i = 0; i < 15; i++) {
		try {
			fs.renameSync(tmp, statePath);
			return;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code === "EPERM" || code === "EACCES" || code === "EBUSY") {
				lastErr = err;
				Atomics.wait(JOB_SYNC_WAIT, 0, 0, 10 + i * 2);
				continue;
			}
			try {
				fs.unlinkSync(tmp);
			} catch {
				/* ignore */
			}
			throw err;
		}
	}
	try {
		fs.unlinkSync(tmp);
	} catch {
		/* ignore */
	}
	throw lastErr;
}

export async function handoff(update: boolean): Promise<Record<string, unknown>> {
	let statePath: string | undefined;
	let job: IndexJob | undefined;
	try {
		fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
		const id = randomUUID();
		statePath = path.join(stateDir(), `${id}.json`);
		job = { id, status: "queued", memoryDir: memoryDir(), update, createdAt: new Date().toISOString() };
		saveJob(statePath, job);
		const logPath = path.join(stateDir(), `${id}.log`);
		const log = fs.openSync(logPath, "a", 0o600);
		try {
			const worker = spawn(
				process.execPath,
				[fileURLToPath(new URL("./index-worker.mjs", import.meta.url)), statePath],
				{
					detached: true,
					windowsHide: true,
					stdio: ["ignore", "ignore", log, "ipc"],
					env: { ...process.env, CODEX_MEMORY_DIR: memoryDir() },
				},
			);
			await new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => {
					worker.kill();
					reject(new Error("Index worker startup acknowledgement timed out"));
				}, 5000);
				const fail = (error: Error) => {
					clearTimeout(timer);
					reject(error);
				};
				worker.once("error", fail);
				worker.once("exit", (code) => fail(new Error(`Index worker exited before acknowledgement (${code})`)));
				worker.once("message", (message: any) => {
					clearTimeout(timer);
					if (message?.ready !== true) {
						reject(new Error("Invalid index worker acknowledgement"));
						return;
					}
					worker.unref();
					resolve();
				});
			});
			return { status: "handed_off", id, statePath, logPath };
		} finally {
			fs.closeSync(log);
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (statePath && job) {
			try {
				saveJob(statePath, { ...job, status: "failed", error: message });
			} catch {
				/* Return the original handoff error. */
			}
		}
		return { status: "failed", error: message, statePath };
	}
}
