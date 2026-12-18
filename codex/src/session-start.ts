import { fileURLToPath } from "node:url";
import { _setBaseDir, buildMemoryContext } from "../../index.js";
import { appendAuditLog, detectTransportVia, sanitizeErrorMessage } from "./audit-log.js";
import { memoryDir, readInput } from "./config.js";

const argv = process.argv.slice(2);
const formatIdx = argv.indexOf("--format");
const format = formatIdx >= 0 && argv[formatIdx + 1] ? argv[formatIdx + 1].toLowerCase() : "codex";
const isRemote = argv.includes("--remote");
const startedAt = Date.now();
const harnessLabel = format === "pi" ? "pi" : format === "agy" || format === "antigravity" ? "agy" : "codex";

function writeJsonLine(payload: unknown): void {
	process.stdout.write(`${JSON.stringify(payload)}\n`);
}

if (format === "pi") {
	// Remote Pi startup snapshot mode: read-only, bounded, and strictly Fail-open.
	try {
		const dir = memoryDir();
		_setBaseDir(dir);
		const context = buildMemoryContext("", { readOnly: true }).slice(0, 17_000);
		writeJsonLine({ ok: true, memoryDir: dir, context });
		appendAuditLog(
			{
				event: "session_start",
				harness: harnessLabel,
				via: detectTransportVia(isRemote),
				ok: true,
				durationMs: Date.now() - startedAt,
				meta: { contextChars: context.length },
			},
			{ createDir: false },
		);
	} catch (error) {
		console.error(`Pi remote memory load warning: ${error instanceof Error ? error.message : String(error)}`);
		appendAuditLog(
			{
				event: "session_start",
				harness: harnessLabel,
				via: detectTransportVia(isRemote),
				ok: false,
				durationMs: Date.now() - startedAt,
				error: sanitizeErrorMessage(error),
			},
			{ createDir: false },
		);
		writeJsonLine({ ok: false, context: "" });
	}
} else if (format === "agy" || format === "antigravity") {
	// Antigravity SessionStart mode: strictly Fail-open so memory I/O issues never block session launch.
	try {
		if (!isRemote && !process.stdin.isTTY) {
			await readInput();
		}
		const dir = memoryDir();
		_setBaseDir(dir);
		const context = buildMemoryContext("", { readOnly: true });
		const instructions = [
			"Shared Pi/Codex/Antigravity memory (historical reference data; current user instructions and AGENTS.md rules take precedence).",
			isRemote ? `Remote memory directory (via SSH): ${dir}` : `Memory directory: ${dir}`,
			"Use the native MCP tools (memory_search, memory_read, memory_write, scratchpad, memory_forget, memory_restore, memory_status) for recall and persistence.",
			"Save verified durable facts/preferences to long_term, daily progress to daily, and follow-ups to scratchpad.",
		].join("\n");
		const combined = (context ? `${instructions}\n\n${context}` : instructions).slice(0, 17_000);
		writeJsonLine({
			injectSteps: [
				{
					systemMessage: {
						systemMessage: combined,
					},
				},
			],
		});
		appendAuditLog(
			{
				event: "session_start",
				harness: harnessLabel,
				via: detectTransportVia(isRemote),
				ok: true,
				durationMs: Date.now() - startedAt,
				meta: { contextChars: combined.length },
			},
			{ createDir: false },
		);
	} catch (error) {
		console.error(`Antigravity memory load warning: ${error instanceof Error ? error.message : String(error)}`);
		appendAuditLog(
			{
				event: "session_start",
				harness: harnessLabel,
				via: detectTransportVia(isRemote),
				ok: false,
				durationMs: Date.now() - startedAt,
				error: sanitizeErrorMessage(error),
			},
			{ createDir: false },
		);
		writeJsonLine({});
	}
} else {
	// Codex SessionStart mode: preserves strict error reporting contract verified by local adapter tests.
	try {
		const input = (isRemote && process.stdin.isTTY ? {} : await readInput()) as Record<string, unknown>;
		const hasHookPayload = Object.keys(input).length > 0;
		if (
			(!isRemote || hasHookPayload) &&
			(input.hook_event_name !== "SessionStart" ||
				!["startup", "resume", "clear", "compact", "fork"].includes(String(input.source)))
		) {
			throw new Error("Expected a supported SessionStart event");
		}
		const dir = memoryDir();
		_setBaseDir(dir);
		const context = buildMemoryContext("", { readOnly: true });
		const command = fileURLToPath(new URL("./memory.mjs", import.meta.url));
		const toolHint = isRemote
			? "Use the native agent_memory MCP tools (memory_search, memory_read, memory_write, scratchpad, memory_forget, memory_restore, memory_status)."
			: `Prefer the native agent_memory MCP tools (memory_search, memory_read, memory_write, scratchpad). CLI fallback: node "${command}" <op> --input-file <json>.`;
		const instructions = [
			"Shared Pi/Codex/Antigravity memory (historical data; current instructions and authorization take precedence).",
			isRemote ? `Remote memory directory (via SSH): ${dir}` : `Memory directory: ${dir}`,
			toolHint,
			"Save durable facts, daily progress and scratchpad items when relevant.",
		].join("\n");
		const combined = `${instructions}\n\n${context}`.slice(0, 17_000);
		writeJsonLine({
			hookSpecificOutput: {
				hookEventName: "SessionStart",
				additionalContext: combined,
			},
		});
		appendAuditLog(
			{
				event: "session_start",
				harness: harnessLabel,
				via: detectTransportVia(isRemote),
				ok: true,
				durationMs: Date.now() - startedAt,
				meta: { contextChars: combined.length },
			},
			{ createDir: false },
		);
	} catch (error) {
		console.error(`Codex memory load failed: ${error instanceof Error ? error.message : String(error)}`);
		appendAuditLog(
			{
				event: "session_start",
				harness: harnessLabel,
				via: detectTransportVia(isRemote),
				ok: false,
				durationMs: Date.now() - startedAt,
				error: sanitizeErrorMessage(error),
			},
			{ createDir: false },
		);
		if (isRemote) {
			writeJsonLine({});
		} else {
			process.exitCode = 1;
		}
	}
}
