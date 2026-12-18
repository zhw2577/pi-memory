import * as fs from "node:fs";
import { Value } from "typebox/value";
import { _setBaseDir, isValidDailyDate, registerMemoryTools, setMemoryBackgroundHost } from "../../index.js";
import { memoryDir, readInput, sessionStamp, updateMode } from "./config.js";
import { handoff } from "./jobs.js";
import { installQmdExecutor } from "./qmd.js";

const aliases: Record<string, string> = {
	read: "memory_read",
	write: "memory_write",
	search: "memory_search",
	status: "memory_status",
	forget: "memory_forget",
	restore: "memory_restore",
	scratchpad: "scratchpad",
};

try {
	const [command, ...args] = process.argv.slice(2);
	let sessionId: string | undefined;
	let inputFile: string | undefined;
	let harness: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const flag = args[i];
		const val = args[i + 1];
		if (flag === "--session-id" && val) {
			sessionId = val;
			i++;
		} else if (flag === "--input-file" && val) {
			inputFile = val;
			i++;
		} else if (flag === "--harness" && val) {
			harness = val;
			i++;
		} else {
			throw new Error("Expected [--session-id <id>] [--input-file <path>] [--harness <codex|agy|pi>]");
		}
	}
	const tools: Record<string, any> = {};
	registerMemoryTools({
		registerTool: (tool: any) => {
			tools[tool.name] = tool;
		},
	} as any);
	const tool = tools[aliases[command] || command];
	if (!tool) throw new Error("Expected read, write, search, status, scratchpad, forget or restore");
	const input = inputFile ? JSON.parse(fs.readFileSync(inputFile, "utf8").replace(/^\uFEFF/, "")) : await readInput();
	const schema = { ...tool.parameters, additionalProperties: false };
	if (!Value.Check(schema, input))
		throw new Error(`Invalid parameters: ${JSON.stringify(Value.Errors(schema, input))}`);
	const params = input as Record<string, any>;
	if (params.date !== undefined && !isValidDailyDate(params.date))
		throw new Error("Invalid daily date; expected YYYY-MM-DD");
	if (
		tool.name === "memory_restore" &&
		!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(params.recoveryId)
	) {
		throw new Error("Invalid recovery ID");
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
	const result = await tool.execute("agent-memory", params, undefined, undefined, {
		hasUI: false,
		sessionManager: { getSessionId: () => sessionStamp(sessionId, harness) },
	});
	const mode = updateMode();
	const indexUpdate =
		needsUpdate || needsEmbed
			? await handoff(needsUpdate)
			: { status: mode === "background" ? "not_requested" : mode };
	console.log(JSON.stringify({ ...result, memoryDir: dir, indexUpdate }));
	if (result.isError) process.exitCode = 1;
} catch (error) {
	console.log(JSON.stringify({ isError: true, error: error instanceof Error ? error.message : String(error) }));
	process.exitCode = 1;
}
