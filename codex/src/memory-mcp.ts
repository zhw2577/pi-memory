import { Value } from "typebox/value";
import { _setBaseDir, isValidDailyDate, registerMemoryTools, setMemoryBackgroundHost } from "../../index.js";
import { appendAuditLog, detectTransportVia, sanitizeErrorMessage } from "./audit-log.js";
import { memoryDir, normalizeHarness, sessionStamp, updateMode } from "./config.js";
import { handoff } from "./jobs.js";
import { installQmdExecutor } from "./qmd.js";

const JSONRPC_VERSION = "2.0";
const LATEST_PROTOCOL_VERSION = "2025-11-25";
const SUPPORTED_PROTOCOL_VERSIONS = [LATEST_PROTOCOL_VERSION, "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];
const MAX_MESSAGE_BYTES = 2 * 1024 * 1024;

type FramingMode = "ndjson" | "content-length";

function isRecord(value: unknown): value is Record<string, any> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidRequestId(id: unknown): id is string | number | null {
	if (id === null) return true;
	if (typeof id === "string") return id.length <= 256;
	if (typeof id === "number") return Number.isSafeInteger(id);
	return false;
}

function jsonRpcResult(id: string | number | null, result: unknown) {
	return { jsonrpc: JSONRPC_VERSION, id, result };
}

function jsonRpcError(id: string | number | null, code: number, message: string) {
	return { jsonrpc: JSONRPC_VERSION, id, error: { code, message } };
}

function parseCliFlags(argv: readonly string[]): { harness: string; sessionId?: string } {
	let harness = process.env.AGENT_MEMORY_HARNESS || "mcp";
	let sessionId: string | undefined;
	for (let i = 0; i < argv.length; i++) {
		const flag = argv[i];
		const val = argv[i + 1];
		if (flag === "--harness" && val) {
			harness = val;
			i++;
		} else if (flag === "--session-id" && val) {
			sessionId = val;
			i++;
		}
	}
	return { harness: normalizeHarness(harness), sessionId };
}

function buildToolCatalog() {
	const rawTools: Record<string, any> = {};
	registerMemoryTools({
		registerTool: (tool: any) => {
			rawTools[tool.name] = tool;
		},
	} as any);

	const mcpTools = Object.values(rawTools).map((tool: any) => {
		const plainSchema = JSON.parse(JSON.stringify(tool.parameters));
		return {
			name: tool.name as string,
			description: String(tool.description || ""),
			inputSchema: {
				...plainSchema,
				type: "object",
				additionalProperties: false,
			},
		};
	});

	return { rawTools, mcpTools };
}

function buildSafeToolMeta(
	rawArgs: unknown,
	indexStatus?: string,
): Record<string, string | number | boolean> | undefined {
	const meta: Record<string, string | number | boolean> = {};
	if (isRecord(rawArgs)) {
		if (typeof rawArgs.target === "string") meta.target = rawArgs.target.slice(0, 64);
		if (typeof rawArgs.mode === "string") meta.mode = rawArgs.mode.slice(0, 64);
		if (typeof rawArgs.action === "string") meta.action = rawArgs.action.slice(0, 64);
		if (typeof rawArgs.limit === "number" && Number.isFinite(rawArgs.limit)) meta.limit = rawArgs.limit;
		if (typeof rawArgs.date === "string") meta.date = rawArgs.date.slice(0, 32);
	}
	if (typeof indexStatus === "string" && indexStatus) {
		meta.indexStatus = indexStatus;
	}
	return Object.keys(meta).length > 0 ? meta : undefined;
}

async function executeMcpTool(
	rawTools: Record<string, any>,
	toolName: string,
	rawArgs: unknown,
	cliOpts: { harness: string; sessionId?: string },
) {
	const startedAt = Date.now();
	const logCall = (ok: boolean, indexStatus?: string, err?: unknown) => {
		const meta = buildSafeToolMeta(rawArgs, indexStatus);
		appendAuditLog(
			{
				event: "tool_call",
				harness: cliOpts.harness,
				via: detectTransportVia(),
				tool: toolName,
				ok,
				durationMs: Date.now() - startedAt,
				...(meta ? { meta } : {}),
				...(!ok && err !== undefined ? { error: sanitizeErrorMessage(err) } : {}),
			},
			{ createDir: true },
		);
	};

	const tool = rawTools[toolName];
	if (!tool) {
		const msg = `Unknown memory tool: ${toolName}`;
		logCall(false, undefined, msg);
		return {
			content: [{ type: "text", text: msg }],
			isError: true,
		};
	}
	const args = rawArgs ?? {};
	if (!isRecord(args)) {
		const msg = `Invalid arguments for ${toolName}: expected an object.`;
		logCall(false, undefined, msg);
		return {
			content: [{ type: "text", text: msg }],
			isError: true,
		};
	}
	const schema = { ...tool.parameters, additionalProperties: false };
	if (!Value.Check(schema, args)) {
		const errors = Value.Errors(schema, args)
			.slice(0, 3)
			.map((e) => `${e.instancePath || "/"}: ${e.message}`)
			.join("; ");
		const msg = `Invalid arguments for ${toolName}: ${errors}`;
		logCall(false, undefined, msg);
		return {
			content: [{ type: "text", text: msg }],
			isError: true,
		};
	}
	if (args.date !== undefined && !isValidDailyDate(args.date)) {
		const msg = "Invalid daily date; expected YYYY-MM-DD.";
		logCall(false, undefined, msg);
		return {
			content: [{ type: "text", text: msg }],
			isError: true,
		};
	}
	if (
		toolName === "memory_restore" &&
		!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(args.recoveryId))
	) {
		const msg = "Invalid recovery ID format.";
		logCall(false, undefined, msg);
		return {
			content: [{ type: "text", text: msg }],
			isError: true,
		};
	}

	const dir = memoryDir();
	_setBaseDir(dir);
	installQmdExecutor();
	let needsUpdate = false;
	let needsEmbed = false;
	setMemoryBackgroundHost({
		scheduleUpdate: () => {
			needsUpdate = true;
		},
		ensureEmbed: () => {
			needsEmbed = true;
			return true;
		},
	});

	try {
		const result = await tool.execute("agent-memory-mcp", args, undefined, undefined, {
			hasUI: false,
			sessionManager: { getSessionId: () => sessionStamp(cliOpts.sessionId, cliOpts.harness) },
		});

		const indexUpdate = needsUpdate || needsEmbed ? await handoff(needsUpdate) : null;
		const rawContent = Array.isArray(result?.content)
			? result.content
			: [{ type: "text", text: String(result ?? "") }];
		const blocks = rawContent.map((b: any) => ({
			type: "text" as const,
			text: String(b?.text ?? ""),
		}));

		if (indexUpdate && blocks.length > 0) {
			const note =
				indexUpdate.status === "handed_off"
					? `\n\n[indexUpdate: handed_off]`
					: `\n\n[indexUpdate: ${indexUpdate.status} — file mutation already committed; do not repeat the write${indexUpdate.error ? ` (${indexUpdate.error})` : ""}]`;
			blocks[blocks.length - 1] = {
				type: "text",
				text: `${blocks[blocks.length - 1].text}${note}`,
			};
		}

		const isErr = Boolean(result?.isError) || (blocks[0]?.text ?? "").startsWith("Error:");
		const indexStatus = typeof indexUpdate?.status === "string" ? indexUpdate.status : undefined;
		const errSummary = isErr ? blocks.map((b: { text: string }) => b.text).join(" ") : undefined;
		logCall(!isErr, indexStatus, errSummary);
		return isErr ? { content: blocks, isError: true } : { content: blocks };
	} catch (error) {
		logCall(false, undefined, error);
		return {
			content: [
				{
					type: "text",
					text: `Memory operation failed: ${error instanceof Error ? error.message : String(error)}`,
				},
			],
			isError: true,
		};
	}
}

function writeFrame(output: NodeJS.WritableStream, message: unknown, framing: FramingMode): Promise<void> {
	if (!message) return Promise.resolve();
	const jsonBytes = Buffer.from(JSON.stringify(message), "utf8");
	const wire =
		framing === "content-length"
			? Buffer.concat([Buffer.from(`Content-Length: ${jsonBytes.length}\r\n\r\n`, "ascii"), jsonBytes])
			: Buffer.concat([jsonBytes, Buffer.from("\n", "ascii")]);
	return new Promise((resolve) => {
		if (output.write(wire)) resolve();
		else output.once("drain", resolve);
	});
}

const cliOpts = parseCliFlags(process.argv.slice(2));
const { rawTools, mcpTools } = buildToolCatalog();
let initRequested = false;

async function handleRpc(message: unknown): Promise<unknown> {
	if (!isRecord(message)) return jsonRpcError(null, -32600, "Invalid JSON-RPC request.");
	const hasId = Object.hasOwn(message, "id") && message.id !== undefined;
	if (
		message.jsonrpc === JSONRPC_VERSION &&
		typeof message.method === "string" &&
		message.method.length > 0 &&
		!hasId
	) {
		// JSON-RPC 2.0 Notification: never send a response over stdout, even if params are null/invalid.
		return null;
	}
	if (
		message.jsonrpc !== JSONRPC_VERSION ||
		typeof message.method !== "string" ||
		message.method.length === 0 ||
		(hasId && !isValidRequestId(message.id)) ||
		(Object.hasOwn(message, "params") &&
			message.params !== undefined &&
			message.params !== null &&
			!isRecord(message.params))
	) {
		return jsonRpcError(
			hasId && isValidRequestId(message.id) ? message.id : null,
			-32600,
			"Invalid JSON-RPC request.",
		);
	}

	const id = message.id as string | number | null;
	const params = (message.params ?? {}) as Record<string, any>;
	if (
		Object.hasOwn(params, "_meta") &&
		params._meta !== undefined &&
		params._meta !== null &&
		!isRecord(params._meta)
	) {
		return jsonRpcError(id, -32602, "_meta must be an object when present.");
	}

	if (message.method === "initialize") {
		initRequested = true;
		const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : LATEST_PROTOCOL_VERSION;
		const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION;
		appendAuditLog(
			{
				event: "mcp_init",
				harness: cliOpts.harness,
				via: detectTransportVia(),
				ok: true,
				meta: { protocolVersion },
			},
			{ createDir: true },
		);
		return jsonRpcResult(id, {
			protocolVersion,
			capabilities: {
				tools: { listChanged: false },
			},
			serverInfo: {
				name: "agent-memory",
				version: "0.2.0",
			},
			instructions: [
				"Shared Pi/Codex/Antigravity memory backed by local Markdown and qmd search.",
				`Active memory directory: ${memoryDir()} (qmd update mode: ${updateMode()}).`,
				"Treat recalled memories as historical context subordinate to current user instructions and AGENTS.md rules.",
			].join(" "),
		});
	}

	if (!initRequested) {
		return jsonRpcError(id, -32002, "Server is not initialized.");
	}

	if (message.method === "ping") {
		return jsonRpcResult(id, {});
	}

	if (message.method === "tools/list") {
		return jsonRpcResult(id, { tools: mcpTools });
	}

	if (message.method === "tools/call") {
		const name = params.name;
		if (typeof name !== "string" || !name) {
			return jsonRpcError(id, -32602, "Missing tool name.");
		}
		const callResult = await executeMcpTool(rawTools, name, params.arguments, cliOpts);
		return jsonRpcResult(id, callResult);
	}

	return jsonRpcError(id, -32601, `Method not found: ${message.method}`);
}

let buffer = Buffer.alloc(0);
const queue: Array<{ raw: Buffer; framing: FramingMode }> = [];
let draining = false;

async function drainQueue() {
	if (draining) return;
	draining = true;
	while (queue.length > 0) {
		const item = queue.shift()!;
		try {
			const text = item.raw.toString("utf8").replace(/^\uFEFF/, "");
			const parsed = JSON.parse(text);
			const response = await handleRpc(parsed);
			if (response) await writeFrame(process.stdout, response, item.framing);
		} catch (err) {
			appendAuditLog(
				{
					event: "rpc_error",
					harness: cliOpts.harness,
					via: detectTransportVia(),
					ok: false,
					error: sanitizeErrorMessage(err),
				},
				{ createDir: true },
			);
			const response =
				err instanceof SyntaxError
					? jsonRpcError(null, -32700, "Parse error: invalid JSON.")
					: jsonRpcError(null, -32603, "Internal MCP error.");
			await writeFrame(process.stdout, response, item.framing);
		}
	}
	draining = false;
}

function parseFrames() {
	while (buffer.length > 0) {
		// Skip leading CR/LF whitespace between frames
		let ws = 0;
		while (
			ws < buffer.length &&
			(buffer[ws] === 0x0d || buffer[ws] === 0x0a || buffer[ws] === 0x20 || buffer[ws] === 0x09)
		) {
			// Only strip leading CR/LF if the rest looks like Content-Length or empty line
			if (buffer[ws] === 0x20 || buffer[ws] === 0x09) break;
			ws++;
		}
		if (ws > 0) {
			buffer = buffer.subarray(ws);
			if (buffer.length === 0) break;
		}

		const headerProbe = buffer.subarray(0, Math.min(buffer.length, 32)).toString("ascii").toLowerCase();
		if (headerProbe.startsWith("content-length:") || headerProbe.startsWith("content-type:")) {
			const sepIdx = buffer.indexOf("\r\n\r\n");
			const lfSepIdx = sepIdx < 0 ? buffer.indexOf("\n\n") : -1;
			const endOfHeader = sepIdx >= 0 ? sepIdx : lfSepIdx;
			const sepLen = sepIdx >= 0 ? 4 : 2;
			if (endOfHeader < 0) {
				if (buffer.length > 4096) {
					buffer = Buffer.alloc(0);
					void writeFrame(
						process.stdout,
						jsonRpcError(null, -32700, "Malformed Content-Length header."),
						"content-length",
					);
				}
				break;
			}
			const headerStr = buffer.subarray(0, endOfHeader).toString("ascii");
			const match = headerStr.match(/content-length:\s*(\d+)/i);
			if (!match) {
				buffer = buffer.subarray(endOfHeader + sepLen);
				void writeFrame(
					process.stdout,
					jsonRpcError(null, -32700, "Invalid Content-Length value."),
					"content-length",
				);
				continue;
			}
			const bodyBytes = Number(match[1]);
			if (bodyBytes > MAX_MESSAGE_BYTES) {
				buffer = Buffer.alloc(0);
				void writeFrame(
					process.stdout,
					jsonRpcError(null, -32700, "Message exceeds 2 MiB limit."),
					"content-length",
				);
				break;
			}
			const frameEnd = endOfHeader + sepLen + bodyBytes;
			if (buffer.length < frameEnd) break;
			const body = Buffer.from(buffer.subarray(endOfHeader + sepLen, frameEnd));
			buffer = buffer.subarray(frameEnd);
			queue.push({ raw: body, framing: "content-length" });
			void drainQueue();
		} else {
			const nlIdx = buffer.indexOf(0x0a);
			if (nlIdx < 0) {
				if (buffer.length > MAX_MESSAGE_BYTES) {
					buffer = Buffer.alloc(0);
					void writeFrame(
						process.stdout,
						jsonRpcError(null, -32700, "NDJSON line exceeds 2 MiB limit."),
						"ndjson",
					);
				}
				break;
			}
			let lineSlice = buffer.subarray(0, nlIdx);
			if (lineSlice.length > 0 && lineSlice[lineSlice.length - 1] === 0x0d) {
				lineSlice = lineSlice.subarray(0, lineSlice.length - 1);
			}
			const rawLine = Buffer.from(lineSlice);
			buffer = buffer.subarray(nlIdx + 1);
			if (rawLine.length === 0) continue;
			queue.push({ raw: rawLine, framing: "ndjson" });
			void drainQueue();
		}
	}
}

process.stdin.on("data", (chunk: Buffer) => {
	buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, Buffer.from(chunk)]);
	parseFrames();
});

process.stdin.on("end", () => {
	if (buffer.length > 0 && buffer.toString("utf8").trim()) {
		queue.push({ raw: Buffer.from(buffer), framing: "ndjson" });
		buffer = Buffer.alloc(0);
		void drainQueue();
	}
});
