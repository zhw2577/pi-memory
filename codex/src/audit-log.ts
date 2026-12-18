import * as fs from "node:fs";
import * as path from "node:path";
import { memoryDir, stateDir } from "./config.js";

const DEFAULT_LOG_MAX_BYTES = 2 * 1024 * 1024;

export interface AuditLogEntry {
	event: string;
	harness?: string;
	via?: "ssh" | "local";
	tool?: string;
	meta?: Record<string, string | number | boolean>;
	ok: boolean;
	durationMs?: number;
	error?: string;
}

export function detectTransportVia(isRemoteFlag?: boolean): "ssh" | "local" {
	return isRemoteFlag || process.env.SSH_CONNECTION || process.env.SSH_CLIENT ? "ssh" : "local";
}

export function sanitizeErrorMessage(err: unknown, maxLen = 240): string {
	const raw = err instanceof Error ? err.message : typeof err === "string" ? err : String(err ?? "");
	const collapsed = raw
		.replace(/Command failed:[^\r\n]*/gi, "Command failed (redacted)")
		.replace(/\s+/g, " ")
		.trim();
	return collapsed.length <= maxLen ? collapsed : collapsed.slice(0, maxLen);
}

/**
 * Append a privacy-safe JSONL audit entry to `<stateDir>/mcp.jsonl` with 2 MiB rotation.
 * Callers must NEVER include `content`, `query`, `text`, `match`, or `reason`.
 */
export function appendAuditLog(entry: AuditLogEntry, opts?: { createDir?: boolean }): void {
	try {
		const memDir = memoryDir();
		const createDir = Boolean(opts?.createDir);
		if (!fs.existsSync(memDir) && !createDir) return;
		const dir = stateDir();
		if (!fs.existsSync(dir)) {
			if (!fs.existsSync(memDir) && !createDir) return;
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		}

		const logPath = path.join(dir, "mcp.jsonl");
		const backupPath = path.join(dir, "mcp.jsonl.1");
		const rawMax = Number(process.env.AGENT_MEMORY_LOG_MAX_BYTES);
		const maxBytes = Number.isInteger(rawMax) && rawMax > 0 ? rawMax : DEFAULT_LOG_MAX_BYTES;

		try {
			if (fs.existsSync(logPath) && fs.statSync(logPath).size >= maxBytes) {
				fs.renameSync(logPath, backupPath);
			}
		} catch {
			/* ignore concurrent rotation contention */
		}

		const record = {
			ts: new Date().toISOString(),
			pid: process.pid,
			...entry,
		};
		fs.appendFileSync(logPath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
	} catch {
		/* logging must never fail or interrupt memory operations */
	}
}
