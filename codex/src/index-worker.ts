import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { appendAuditLog, sanitizeErrorMessage } from "./audit-log.js";
import { type IndexJob, saveJob } from "./jobs.js";
import { runQmd } from "./qmd.js";

const WORKER_STALE_MS = 16 * 60_000;
const DEFAULT_CLEANUP_INTERVAL_MS = 6 * 60 * 60_000;
const DEFAULT_JOB_RETENTION_MS = 7 * 24 * 60 * 60_000;
const MAX_RETAINED_JOB_FILES = 200;
const UUID_JOB_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(json|log)$/i;

interface PendingState {
	update: boolean;
	jobPaths: string[];
}

interface WorkerLock {
	pid: number;
	host: string;
	token: string;
	createdAt: number;
}

function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

const SYNC_WAIT = new Int32Array(new SharedArrayBuffer(4));

function writeJsonAtomic(filePath: string, data: unknown): void {
	const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(data)}\n`, { mode: 0o600 });
	let lastErr: unknown;
	for (let i = 0; i < 15; i++) {
		try {
			fs.renameSync(tmp, filePath);
			return;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code === "EPERM" || code === "EACCES" || code === "EBUSY") {
				lastErr = err;
				Atomics.wait(SYNC_WAIT, 0, 0, 10 + i * 2);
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

function readJsonSafe<T>(filePath: string): T | null {
	try {
		return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
	} catch {
		return null;
	}
}

async function withPendingLock<T>(dir: string, fn: () => T): Promise<T> {
	const lockFile = path.join(dir, ".pending.lock");
	const deadline = Date.now() + 8_000;
	while (true) {
		try {
			const fd = fs.openSync(lockFile, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
			fs.writeFileSync(fd, String(process.pid), "utf8");
			fs.closeSync(fd);
			break;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code !== "EEXIST" && code !== "EPERM" && code !== "EACCES") throw err;
			try {
				const st = fs.statSync(lockFile);
				if (Date.now() - st.mtimeMs > 10_000) fs.unlinkSync(lockFile);
			} catch {
				/* ignore */
			}
			if (Date.now() >= deadline) throw new Error("Timed out acquiring .pending.lock");
			await new Promise((r) => setTimeout(r, 15 + Math.floor(Math.random() * 25)));
		}
	}
	try {
		return fn();
	} finally {
		try {
			fs.unlinkSync(lockFile);
		} catch {
			/* ignore */
		}
	}
}

function isWorkerLockActive(lockPath: string): boolean {
	try {
		const st = fs.statSync(lockPath);
		if (Date.now() - st.mtimeMs > WORKER_STALE_MS) return false;
		const meta = readJsonSafe<WorkerLock>(lockPath);
		if (!meta || typeof meta.pid !== "number") return false;
		if (meta.host === os.hostname() && !isProcessAlive(meta.pid)) return false;
		return true;
	} catch {
		return false;
	}
}

async function sendReadyAck(): Promise<void> {
	if (process.send) {
		await new Promise<void>((resolve, reject) =>
			process.send?.({ ready: true }, (error: Error | null) => (error ? reject(error) : resolve())),
		);
		process.disconnect?.();
	}
}

function cleanupIntervalMs(): number {
	const raw = process.env.AGENT_MEMORY_CLEANUP_INTERVAL_MS;
	if (raw === undefined || raw.trim() === "") return DEFAULT_CLEANUP_INTERVAL_MS;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_CLEANUP_INTERVAL_MS;
}

function jobRetentionMs(): number {
	const raw = process.env.AGENT_MEMORY_JOB_RETENTION_MS;
	if (raw === undefined || raw.trim() === "") return DEFAULT_JOB_RETENTION_MS;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_JOB_RETENTION_MS;
}

function pruneOldJobFiles(dir: string, keepPaths: ReadonlySet<string>, maxAgeMs: number): number {
	let entries: string[];
	try {
		entries = fs.readdirSync(dir);
	} catch {
		return 0;
	}
	const now = Date.now();
	const cutoff = now - maxAgeMs;
	const fresh: Array<{ fullPath: string; mtimeMs: number }> = [];
	let removed = 0;

	const tryUnlink = (fullPath: string): boolean => {
		try {
			fs.unlinkSync(fullPath);
			return true;
		} catch {
			return false;
		}
	};

	for (const name of entries) {
		if (!UUID_JOB_RE.test(name)) continue;
		const fullPath = path.resolve(dir, name);
		if (keepPaths.has(fullPath)) continue;
		let st: fs.Stats;
		try {
			st = fs.statSync(fullPath);
		} catch {
			continue;
		}
		if (maxAgeMs === 0 || st.mtimeMs < cutoff) {
			if (tryUnlink(fullPath)) removed++;
		} else {
			fresh.push({ fullPath, mtimeMs: st.mtimeMs });
		}
	}

	if (fresh.length > MAX_RETAINED_JOB_FILES) {
		fresh.sort((a, b) => a.mtimeMs - b.mtimeMs);
		const excess = fresh.length - MAX_RETAINED_JOB_FILES;
		for (let i = 0; i < excess; i++) {
			if (tryUnlink(fresh[i].fullPath)) removed++;
		}
	}

	return removed;
}

const statePath = process.argv[2];
let initialJob: IndexJob | undefined;

try {
	initialJob = JSON.parse(fs.readFileSync(statePath, "utf8")) as IndexJob;
	const dir = path.dirname(statePath);
	const workerLockPath = path.join(dir, "worker.lock");
	const pendingPath = path.join(dir, "pending.json");
	const lastCleanupPath = path.join(dir, "last-cleanup.json");
	const myToken = randomUUID();

	const acquired = await withPendingLock(dir, () => {
		if (isWorkerLockActive(workerLockPath)) {
			const prev = readJsonSafe<PendingState>(pendingPath) ?? { update: false, jobPaths: [] };
			const mergedPaths = Array.from(new Set([...prev.jobPaths, statePath]));
			writeJsonAtomic(pendingPath, {
				update: Boolean(prev.update || initialJob?.update),
				jobPaths: mergedPaths,
			});
			if (initialJob) saveJob(statePath, { ...initialJob, status: "running" });
			return false;
		}
		const lockPayload: WorkerLock = {
			pid: process.pid,
			host: os.hostname(),
			token: myToken,
			createdAt: Date.now(),
		};
		writeJsonAtomic(workerLockPath, lockPayload);
		return true;
	});

	await sendReadyAck();

	if (acquired) {
		try {
			let nextUpdate = Boolean(initialJob.update);
			let nextPaths = [statePath];

			while (true) {
				const drained = await withPendingLock(dir, () => {
					const pending = readJsonSafe<PendingState>(pendingPath);
					if (pending) {
						try {
							fs.unlinkSync(pendingPath);
						} catch {
							/* ignore */
						}
					}
					return pending;
				});

				const batchUpdate = Boolean(nextUpdate || drained?.update);
				const batchPaths = Array.from(new Set([...nextPaths, ...(drained?.jobPaths ?? [])]));
				nextUpdate = false;
				nextPaths = [];

				for (const p of batchPaths) {
					const j = readJsonSafe<IndexJob>(p);
					if (j) saveJob(p, { ...j, status: "running" });
				}

				let batchSucceeded = false;
				try {
					if (batchUpdate) await runQmd(["update"], { timeout: 30_000 });
					await runQmd(["embed"], { timeout: 10 * 60_000 });
					batchSucceeded = true;
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					console.error(message);
					appendAuditLog({
						event: "index_batch",
						harness: "worker",
						via: "local",
						ok: false,
						error: sanitizeErrorMessage(err),
					});
					const finishedAt = new Date().toISOString();
					for (const p of batchPaths) {
						const j = readJsonSafe<IndexJob>(p);
						if (j) saveJob(p, { ...j, status: "failed", error: message, finishedAt });
					}
					initialJob = undefined;
					process.exitCode = 1;
				}

				if (batchSucceeded) {
					const interval = cleanupIntervalMs();
					if (interval > 0) {
						const last = readJsonSafe<{ lastCleanupAt?: number }>(lastCleanupPath)?.lastCleanupAt ?? 0;
						if (Date.now() - last >= interval) {
							let cleanupOk = false;
							let cleanupErr: unknown;
							try {
								await runQmd(["cleanup"], { timeout: 5 * 60_000 });
								writeJsonAtomic(lastCleanupPath, { lastCleanupAt: Date.now() });
								cleanupOk = true;
							} catch (err) {
								cleanupErr = err;
								console.error(`qmd cleanup warning: ${err instanceof Error ? err.message : String(err)}`);
							}
							const keep = new Set<string>();
							for (const p of batchPaths) {
								const resolved = path.resolve(p);
								keep.add(resolved);
								if (resolved.toLowerCase().endsWith(".json")) {
									keep.add(resolved.replace(/\.json$/i, ".log"));
								}
							}
							const pruned = pruneOldJobFiles(dir, keep, jobRetentionMs());
							appendAuditLog({
								event: "index_maintenance",
								harness: "worker",
								via: "local",
								ok: cleanupOk,
								meta: { prunedJobFiles: pruned },
								...(cleanupErr !== undefined ? { error: sanitizeErrorMessage(cleanupErr) } : {}),
							});
						}
					}

					const finishedAt = new Date().toISOString();
					for (const p of batchPaths) {
						const j = readJsonSafe<IndexJob>(p);
						if (j) saveJob(p, { ...j, status: "complete", finishedAt });
					}
					initialJob = undefined;
				}

				const shouldContinue = await withPendingLock(dir, () => {
					if (fs.existsSync(pendingPath)) return true;
					const current = readJsonSafe<WorkerLock>(workerLockPath);
					if (current?.token === myToken) {
						try {
							fs.unlinkSync(workerLockPath);
						} catch {
							/* ignore */
						}
					}
					return false;
				});

				if (!shouldContinue) break;
			}
		} finally {
			const current = readJsonSafe<WorkerLock>(workerLockPath);
			if (current?.token === myToken) {
				try {
					fs.unlinkSync(workerLockPath);
				} catch {
					/* ignore */
				}
			}
		}
	}
} catch (error) {
	const message = error instanceof Error ? error.message : String(error);
	console.error(message);
	if (initialJob) {
		try {
			saveJob(statePath, { ...initialJob, status: "failed", error: message, finishedAt: new Date().toISOString() });
		} catch {
			/* ignore */
		}
	}
	process.exitCode = 1;
}
