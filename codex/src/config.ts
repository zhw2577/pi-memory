import { createHash } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";

export function memoryDir(): string {
	const configured = process.env.AGENT_MEMORY_DIR || process.env.CODEX_MEMORY_DIR || process.env.PI_MEMORY_DIR;
	if (configured && !path.isAbsolute(configured)) throw new Error("Memory directory must be an absolute path");
	return configured || path.join(os.homedir(), ".agent-memory");
}

export function stateDir(): string {
	// Shared across Codex, Antigravity and CLI callers so worker.lock, pending.json
	// and last-cleanup.json are never split by host-private PLUGIN_DATA directories.
	// qmd ignores dot-prefixed directories (dot: false).
	const configured = process.env.AGENT_MEMORY_STATE_DIR || process.env.CODEX_MEMORY_STATE_DIR;
	return configured || path.join(memoryDir(), ".index-state");
}

export type HarnessKind = "codex" | "agy" | "pi" | "mcp";

export function normalizeHarness(raw?: string): HarnessKind {
	const v = (raw || process.env.AGENT_MEMORY_HARNESS || "codex").trim().toLowerCase();
	if (v === "agy" || v === "antigravity") return "agy";
	if (v === "pi") return "pi";
	if (v === "mcp") return "mcp";
	return "codex";
}

export function sessionStamp(sessionId?: string, harnessRaw?: string): string {
	const harness = normalizeHarness(harnessRaw);
	const prefix = harness === "agy" ? "a" : harness === "pi" ? "p" : harness === "mcp" ? "m" : "c";
	const source =
		sessionId ||
		(harness === "codex"
			? process.env.CODEX_THREAD_ID
			: process.env.AGY_CONVERSATION_ID || process.env.ANTIGRAVITY_CONVERSATION_ID || process.env.CODEX_THREAD_ID);
	return source ? `${prefix}${createHash("sha256").update(source).digest("hex").slice(0, 7)}` : `${prefix}unknown`;
}

export function updateMode(): "background" | "manual" | "off" {
	const mode = (process.env.PI_MEMORY_QMD_UPDATE || "background").toLowerCase();
	return mode === "manual" || mode === "off" ? mode : "background";
}

export async function readInput(): Promise<unknown> {
	let input = "";
	process.stdin.setEncoding("utf8");
	for await (const chunk of process.stdin) {
		input += chunk;
		if (input.length > 1_000_000) throw new Error("JSON input exceeds 1,000,000 characters");
	}
	return input.trim() ? JSON.parse(input.replace(/^\uFEFF/, "")) : {};
}
