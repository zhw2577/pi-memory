/**
 * Satellite SSH Memory Extension for Pi on macOS / Linux / remote laptops.
 *
 * Bridges Pi's native memory tools and session-start memory snapshot over SSH
 * to the central Memory Brain running `memory-mcp.mjs` + `session-start.mjs`.
 * Zero local qmd, zero local embedding models, zero npm dependencies, and strictly
 * Fail-open when offline so Satellite Pi sessions never hang.
 */

import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

interface RemoteMemoryConfig {
	sshTarget: string;
	remoteScriptsDir: string;
	sshBin?: string;
	connectTimeoutSec?: number;
}

const CLIENT_LOG_MAX_BYTES = 256 * 1024;

function getRemoteHome(): string {
	return process.env.AGENT_MEMORY_REMOTE_HOME || path.join(os.homedir(), ".agent-memory-remote");
}

function sanitizeDetail(text: unknown, maxLen = 240): string {
	const raw = text instanceof Error ? text.message : typeof text === "string" ? text : String(text ?? "");
	const flat = raw.replace(/\s+/g, " ").trim();
	return flat.length <= maxLen ? flat : flat.slice(0, maxLen);
}

function appendClientLog(event: string, detail: string): void {
	try {
		const remoteHome = getRemoteHome();
		fs.mkdirSync(remoteHome, { recursive: true, mode: 0o700 });
		const logPath = path.join(remoteHome, "client.log");
		const backupPath = path.join(remoteHome, "client.log.1");
		try {
			if (fs.existsSync(logPath) && fs.statSync(logPath).size >= CLIENT_LOG_MAX_BYTES) {
				fs.renameSync(logPath, backupPath);
			}
		} catch {
			/* ignore rotation error */
		}
		const line = `[${new Date().toISOString()}] ${event} ${sanitizeDetail(detail, 320)}\n`;
		fs.appendFileSync(logPath, line, { encoding: "utf8", mode: 0o600 });
	} catch {
		/* client logging must never fail or throw */
	}
}

function loadConfig(): RemoteMemoryConfig | null {
	const configPath = path.join(getRemoteHome(), "config.json");
	let fileCfg: Partial<RemoteMemoryConfig> = {};
	try {
		if (fs.existsSync(configPath)) {
			fileCfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
		}
	} catch {
		// Ignore malformed config and fall back to env overrides.
	}
	const sshTarget = (process.env.AGENT_MEMORY_SSH_TARGET || fileCfg.sshTarget || "").trim();
	const remoteScriptsDir = (process.env.AGENT_MEMORY_REMOTE_SCRIPTS_DIR || fileCfg.remoteScriptsDir || "").trim();
	if (!sshTarget || !remoteScriptsDir) return null;
	return {
		sshTarget,
		remoteScriptsDir,
		sshBin: (process.env.AGENT_MEMORY_SSH_BIN || fileCfg.sshBin || "/usr/bin/ssh").trim(),
		connectTimeoutSec: Number(fileCfg.connectTimeoutSec) > 0 ? Number(fileCfg.connectTimeoutSec) : 5,
	};
}

function fetchStartupSnapshot(cfg: RemoteMemoryConfig): Promise<string> {
	return new Promise((resolve) => {
		const remoteCmd = `node ${cfg.remoteScriptsDir}/session-start.mjs --format pi --remote`;
		const args = [
			"-T",
			"-n",
			"-o",
			"BatchMode=yes",
			"-o",
			`ConnectTimeout=${Math.min(cfg.connectTimeoutSec ?? 5, 4)}`,
			"-o",
			"ServerAliveInterval=3",
			"-o",
			"ServerAliveCountMax=1",
			cfg.sshTarget,
			remoteCmd,
		];
		execFile(
			cfg.sshBin || "/usr/bin/ssh",
			args,
			{ timeout: 6_000, maxBuffer: 2 * 1024 * 1024 },
			(err, stdout, stderr) => {
				if (err || !stdout) {
					const errText = err ? err.message : "empty stdout";
					const stderrText = stderr ? ` stderr=${sanitizeDetail(stderr, 160)}` : "";
					appendClientLog(
						"session-start-snapshot",
						`target=${cfg.sshTarget} err=${sanitizeDetail(errText)}${stderrText}`,
					);
					resolve("");
					return;
				}
				try {
					const parsed = JSON.parse(String(stdout).trim());
					if (parsed?.ok && typeof parsed.context === "string") {
						resolve(parsed.context);
					} else {
						appendClientLog("session-start-snapshot", `target=${cfg.sshTarget} err=remote returned ok=false`);
						resolve("");
					}
				} catch (parseErr) {
					appendClientLog(
						"session-start-snapshot",
						`target=${cfg.sshTarget} err=invalid JSON (${sanitizeDetail(parseErr)})`,
					);
					resolve("");
				}
			},
		);
	});
}

class SshMcpClient {
	private child: ChildProcessWithoutNullStreams | null = null;
	private nextId = 1;
	private pending = new Map<
		number,
		{ resolve: (val: any) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
	>();
	private lineBuf = "";
	private initPromise: Promise<void> | null = null;
	private sessionId = "";
	private readonly getConfig: () => RemoteMemoryConfig | null;

	constructor(getConfig: () => RemoteMemoryConfig | null) {
		this.getConfig = getConfig;
	}

	private failAll(reason: Error): void {
		for (const [, entry] of this.pending) {
			clearTimeout(entry.timer);
			entry.reject(reason);
		}
		this.pending.clear();
	}

	async close(): Promise<void> {
		this.initPromise = null;
		this.lineBuf = "";
		const proc = this.child;
		this.child = null;
		this.failAll(new Error("SSH memory session closed"));
		if (!proc) return;
		try {
			proc.stdin.end();
		} catch {}
		if (proc.exitCode === null && proc.signalCode === null) {
			await new Promise<void>((resolve) => {
				const killTimer = setTimeout(() => {
					try {
						proc.kill("SIGKILL");
					} catch {}
					resolve();
				}, 1_000);
				proc.once("exit", () => {
					clearTimeout(killTimer);
					resolve();
				});
				try {
					proc.kill("SIGTERM");
				} catch {}
			});
		}
	}

	private async ensureConnected(sessionId: string): Promise<void> {
		if (this.child && this.child.exitCode === null && this.sessionId === sessionId && this.initPromise) {
			return this.initPromise;
		}
		if (this.child) {
			await this.close();
		}
		const cfg = this.getConfig();
		if (!cfg) {
			throw new Error(
				"Satellite shared memory is not configured. Run `bash remote/install-satellite.sh <memory-brain-ssh>` first.",
			);
		}
		this.sessionId = sessionId;
		const safeSid = sessionId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
		const sidArg = safeSid ? ` --session-id ${safeSid}` : "";
		const remoteCmd = `node ${cfg.remoteScriptsDir}/memory-mcp.mjs --harness pi${sidArg}`;
		const sshArgs = [
			"-T",
			"-o",
			"BatchMode=yes",
			"-o",
			`ConnectTimeout=${cfg.connectTimeoutSec ?? 5}`,
			"-o",
			"ServerAliveInterval=30",
			"-o",
			"ServerAliveCountMax=2",
			cfg.sshTarget,
			remoteCmd,
		];

		const proc = spawn(cfg.sshBin || "/usr/bin/ssh", sshArgs, {
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.child = proc;
		this.lineBuf = "";
		let stderrTail = "";

		proc.stderr.setEncoding("utf8");
		proc.stderr.on("data", (chunk: string) => {
			stderrTail = (stderrTail + chunk).slice(-1_500);
		});

		proc.stdout.setEncoding("utf8");
		proc.stdout.on("data", (chunk: string) => {
			this.lineBuf += chunk;
			let nl = this.lineBuf.indexOf("\n");
			while (nl !== -1) {
				const line = this.lineBuf.slice(0, nl).trim();
				this.lineBuf = this.lineBuf.slice(nl + 1);
				if (line.startsWith("{")) {
					try {
						const msg = JSON.parse(line);
						if (typeof msg.id === "number" && this.pending.has(msg.id)) {
							const entry = this.pending.get(msg.id)!;
							this.pending.delete(msg.id);
							clearTimeout(entry.timer);
							if (msg.error) {
								entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
							} else {
								entry.resolve(msg.result);
							}
						}
					} catch {
						// Ignore non-JSON banner lines if any.
					}
				}
				nl = this.lineBuf.indexOf("\n");
			}
		});

		let disconnectHandled = false;
		const onDisconnect = (err?: Error) => {
			if (disconnectHandled) return;
			disconnectHandled = true;
			const unexpected = this.child === proc;
			if (unexpected) {
				this.child = null;
				this.initPromise = null;
			}
			const detail = stderrTail.trim() ? `: ${stderrTail.trim()}` : "";
			const errMsg = err?.message || `SSH connection to ${cfg.sshTarget} closed`;
			if (unexpected) {
				appendClientLog(
					"mcp-disconnect",
					`target=${cfg.sshTarget} reason=${sanitizeDetail(errMsg)}${stderrTail.trim() ? ` stderr=${sanitizeDetail(stderrTail, 160)}` : ""}`,
				);
			}
			this.failAll(new Error(`${errMsg}${detail}`));
		};
		proc.once("error", (err) => onDisconnect(err));
		proc.once("exit", (code, sig) =>
			onDisconnect(new Error(`SSH memory process exited (code=${code ?? "null"}, signal=${sig ?? "null"})`)),
		);

		this.initPromise = (async () => {
			await this.sendRpc(
				"initialize",
				{
					protocolVersion: "2025-11-25",
					capabilities: {},
					clientInfo: { name: "pi-agent-memory-ssh", version: "0.2.0" },
				},
				12_000,
			);
			if (this.child === proc) {
				proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
			}
		})();

		try {
			await this.initPromise;
		} catch (err) {
			await this.close();
			throw err;
		}
	}

	private sendRpc(method: string, params: unknown, timeoutMs: number): Promise<any> {
		const proc = this.child;
		if (!proc || proc.exitCode !== null) {
			return Promise.reject(new Error("SSH memory transport is not connected"));
		}
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`Remote memory RPC '${method}' timed out after ${Math.round(timeoutMs / 1000)}s`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (err) => {
				if (err) {
					clearTimeout(timer);
					this.pending.delete(id);
					reject(err);
				}
			});
		});
	}

	async callTool(name: string, args: Record<string, unknown>, sessionId: string, timeoutMs = 25_000): Promise<any> {
		await this.ensureConnected(sessionId);
		return this.sendRpc("tools/call", { name, arguments: args }, timeoutMs);
	}
}

export default function (pi: any) {
	const client = new SshMcpClient(loadConfig);
	let memorySnapshot: string | null = null;

	const resetSession = async () => {
		memorySnapshot = null;
		await client.close();
	};

	pi.on("session_start", resetSession);
	pi.on("session_shutdown", resetSession);
	pi.on("session_before_compact", async () => {
		// Compaction drops earlier tool-call history; refresh snapshot on next turn.
		memorySnapshot = null;
	});

	pi.on("before_agent_start", async (event: any) => {
		if (memorySnapshot === null) {
			const cfg = loadConfig();
			memorySnapshot = cfg ? await fetchStartupSnapshot(cfg) : "";
		}
		if (!memorySnapshot) return;

		const headerLines = [
			"\n\n## Memory",
			"(Loaded from central Memory Brain over SSH at session start. Use memory_read / memory_search for the authoritative latest state; anything written this session is in tool-call history.)",
			"The following memory files have been loaded. Use the memory_write tool to persist important information.",
			"- Decisions, preferences, and durable facts \u2192 MEMORY.md",
			"- Day-to-day notes and running context \u2192 daily/<YYYY-MM-DD>.md",
			"- Things to fix later or keep in mind \u2192 scratchpad tool",
			"- Use memory_search to find past context across all memory files (keyword, semantic, or deep search).",
			"- Use #tags (e.g. #decision, #preference) and [[links]] (e.g. [[auth-strategy]]) in memory content to improve future search recall.",
			'- If someone says "remember this," write it immediately.',
			"",
			memorySnapshot,
		];
		return {
			systemPrompt: (event.systemPrompt || "") + headerLines.join("\n"),
		};
	});

	const invokeRemote = async (toolName: string, params: Record<string, unknown>, ctx: any, timeoutMs = 25_000) => {
		const sid = typeof ctx?.sessionManager?.getSessionId === "function" ? ctx.sessionManager.getSessionId() : "pi";
		try {
			const res = await client.callTool(toolName, params ?? {}, sid, timeoutMs);
			if (memorySnapshot === "") {
				// Host became reachable after an offline startup; allow next turn to hydrate context.
				memorySnapshot = null;
			}
			if ((toolName === "memory_forget" || toolName === "memory_restore") && !res?.isError) {
				memorySnapshot = null;
			}
			return {
				content: Array.isArray(res?.content) ? res.content : [{ type: "text", text: JSON.stringify(res ?? {}) }],
				isError: Boolean(res?.isError),
				details: { remote: true, tool: toolName },
			};
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			appendClientLog("tool-error", `tool=${toolName} err=${sanitizeDetail(msg)}`);
			return {
				content: [
					{
						type: "text",
						text: `Remote shared memory (${toolName}) unavailable over SSH: ${msg}`,
					},
				],
				isError: true,
				details: { remote: true, tool: toolName },
			};
		}
	};

	pi.registerTool({
		name: "memory_write",
		label: "Memory Write",
		description: [
			"Write to shared memory files on the central Memory Brain over SSH. Two targets:",
			"- 'long_term': Write to MEMORY.md (curated durable facts, decisions, preferences). Mode: 'append' or 'overwrite'.",
			"- 'daily': Append to today's daily log (daily/<YYYY-MM-DD>.md). Always appends.",
			"Use this when the user asks you to remember something, or when you learn important preferences/decisions.",
			"Use #tags (e.g. #decision, #preference, #lesson, #bug) and [[links]] (e.g. [[auth-strategy]]) in content to improve searchability.",
		].join("\n"),
		parameters: {
			type: "object",
			properties: {
				target: {
					type: "string",
					enum: ["long_term", "daily"],
					description: "Where to write: 'long_term' for MEMORY.md, 'daily' for today's daily log",
				},
				content: { type: "string", description: "Content to write (Markdown)" },
				mode: {
					type: "string",
					enum: ["append", "overwrite"],
					description: "Write mode for long_term target. Default: 'append'. Daily always appends.",
				},
			},
			required: ["target", "content"],
			additionalProperties: false,
		},
		execute: (_id: string, params: Record<string, unknown>, _sig: any, _onUpd: any, ctx: any) =>
			invokeRemote("memory_write", params, ctx),
	});

	pi.registerTool({
		name: "scratchpad",
		label: "Scratchpad",
		description: [
			"Manage a shared checklist of things to fix later or keep in mind. Actions:",
			"- 'add': Add a new unchecked item (- [ ] text)",
			"- 'done': Mark an item as done (- [x] text). Match by substring.",
			"- 'undo': Uncheck a done item back to open. Match by substring.",
			"- 'clear_done': Remove all checked items from the list.",
			"- 'list': Show all items.",
		].join("\n"),
		parameters: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: ["add", "done", "undo", "clear_done", "list"],
					description: "What to do",
				},
				text: {
					type: "string",
					description: "Item text for add, or substring to match for done/undo",
				},
			},
			required: ["action"],
			additionalProperties: false,
		},
		execute: (_id: string, params: Record<string, unknown>, _sig: any, _onUpd: any, ctx: any) =>
			invokeRemote("scratchpad", params, ctx),
	});

	pi.registerTool({
		name: "memory_read",
		label: "Memory Read",
		description: [
			"Read a shared memory file from the central Memory Brain over SSH. Targets:",
			"- 'long_term': Read MEMORY.md",
			"- 'scratchpad': Read SCRATCHPAD.md",
			"- 'daily': Read a specific day's log (default: today). Pass date as YYYY-MM-DD.",
			"- 'list': List all daily log files.",
		].join("\n"),
		parameters: {
			type: "object",
			properties: {
				target: {
					type: "string",
					enum: ["long_term", "scratchpad", "daily", "list"],
					description: "What to read",
				},
				date: {
					type: "string",
					description: "Date for daily log (YYYY-MM-DD). Default: today.",
				},
			},
			required: ["target"],
			additionalProperties: false,
		},
		execute: (_id: string, params: Record<string, unknown>, _sig: any, _onUpd: any, ctx: any) =>
			invokeRemote("memory_read", params, ctx),
	});

	pi.registerTool({
		name: "memory_forget",
		label: "Memory Forget",
		description: [
			"Remove matching entries from shared MEMORY.md or a daily log and save a durable recovery record.",
			"Use target 'long_term' (default) for MEMORY.md or 'daily' for daily/<YYYY-MM-DD>.md.",
		].join("\n"),
		parameters: {
			type: "object",
			properties: {
				match: {
					type: "string",
					description: "Case-insensitive text to match inside the entry or section to remove",
				},
				target: {
					type: "string",
					enum: ["long_term", "daily"],
					description: "Where to forget from: 'long_term' (default) or 'daily'",
				},
				date: {
					type: "string",
					description: "Date for daily target (YYYY-MM-DD). Default: today.",
				},
			},
			required: ["match"],
			additionalProperties: false,
		},
		execute: (_id: string, params: Record<string, unknown>, _sig: any, _onUpd: any, ctx: any) =>
			invokeRemote("memory_forget", params, ctx),
	});

	pi.registerTool({
		name: "memory_restore",
		label: "Memory Restore",
		description: [
			"Restore entries removed by memory_forget using the recovery ID returned by that tool.",
			"Restoration is idempotent and appends only missing entries, so later memory writes survive.",
		].join("\n"),
		parameters: {
			type: "object",
			properties: {
				recoveryId: {
					type: "string",
					description: "Recovery ID returned by memory_forget",
				},
			},
			required: ["recoveryId"],
			additionalProperties: false,
		},
		execute: (_id: string, params: Record<string, unknown>, _sig: any, _onUpd: any, ctx: any) =>
			invokeRemote("memory_restore", params, ctx),
	});

	pi.registerTool({
		name: "memory_search",
		label: "Memory Search",
		description: [
			"Search across all shared memory files (MEMORY.md, SCRATCHPAD.md, daily logs) via qmd on the central Memory Brain.",
			"Modes:",
			"- 'keyword' (default, ~30ms): Fast BM25 search. Best for specific terms, dates, names, #tags, [[links]].",
			"- 'semantic' (~2s): Meaning-based search. Finds related concepts even with different wording.",
			"- 'deep' (~10s): Hybrid search with reranking. Use when other modes don't find what you need.",
		].join("\n"),
		parameters: {
			type: "object",
			properties: {
				query: { type: "string", description: "Search query" },
				mode: {
					type: "string",
					enum: ["keyword", "semantic", "deep"],
					description: "Search mode. Default: 'keyword'.",
				},
				limit: { type: "number", description: "Max results (default: 5)" },
			},
			required: ["query"],
			additionalProperties: false,
		},
		execute: (_id: string, params: Record<string, unknown>, _sig: any, _onUpd: any, ctx: any) =>
			invokeRemote("memory_search", params, ctx, 65_000),
	});

	pi.registerTool({
		name: "memory_status",
		label: "Memory Status",
		description:
			"Report the health of the shared memory system on the central Memory Brain: file counts, qmd search status, collection & embedding readiness.",
		parameters: {
			type: "object",
			properties: {},
			additionalProperties: false,
		},
		execute: (_id: string, params: Record<string, unknown>, _sig: any, _onUpd: any, ctx: any) =>
			invokeRemote("memory_status", params, ctx),
	});
}
