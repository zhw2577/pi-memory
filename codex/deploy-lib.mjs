// Pure helpers for codex/deploy-brain.mjs (kept separate so they can be unit-tested without touching a real machine).

const BEGIN = "# BEGIN agent-memory-local";
const END = "# END agent-memory-local";

function splitSections(lines) {
	const sections = [];
	let current = { name: "", start: 0 };
	lines.forEach((line, i) => {
		const m = line.match(/^\s*\[\[?([^\]]+)\]\]?\s*$/);
		if (m) {
			sections.push({ ...current, end: i });
			current = { name: m[1].trim(), start: i };
		}
	});
	sections.push({ ...current, end: lines.length });
	return sections;
}

const normalizePath = (s) => s.replace(/\\\\/g, "/").replace(/\\/g, "/").toLowerCase();

/**
 * Make ~/.codex/config.toml point `[mcp_servers.agent_memory]` at the deployed plugin script and keep
 * `[features] hooks = true / memories = false`. Idempotent: returns changed=false when nothing needs to change.
 */
export function upsertCodexLocalConfig(toml, scriptPath) {
	const original = (toml || "").replace(/\r\n/g, "\n");
	let lines = original.split("\n");

	// 1. MCP server table
	const mcpSections = splitSections(lines).filter((s) => s.name === "mcp_servers.agent_memory" || s.name.startsWith("mcp_servers.agent_memory."));
	const main = mcpSections.find((s) => s.name === "mcp_servers.agent_memory");
	const mainText = main ? lines.slice(main.start, main.end).join("\n") : "";
	const alreadyCorrect =
		main !== undefined &&
		mcpSections.length === 1 &&
		normalizePath(mainText).includes(normalizePath(scriptPath)) &&
		/--harness/.test(mainText) &&
		/codex/.test(mainText.split("--harness")[1] || "");
	if (!alreadyCorrect) {
		// drop managed markers + every existing agent_memory table, then append one managed block
		const drop = new Set();
		for (const s of mcpSections) for (let i = s.start; i < s.end; i++) drop.add(i);
		lines = lines.filter((_, i) => !drop.has(i));
		const text = lines.join("\n").replace(new RegExp(`\\n?${BEGIN}[\\s\\S]*?${END}\\n?`, "g"), "\n");
		lines = text.split("\n");
		while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
		lines.push(
			"",
			BEGIN,
			"[mcp_servers.agent_memory]",
			'command = "node"',
			`args = [${JSON.stringify(scriptPath)}, "--harness", "codex"]`,
			"startup_timeout_sec = 30",
			END,
		);
	}

	// 2. features
	let sections = splitSections(lines);
	const features = sections.find((s) => s.name === "features");
	if (!features) {
		while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
		lines.push("", "[features]", "hooks = true", "memories = false");
	} else {
		let sawHooks = false;
		let sawMemories = false;
		for (let i = features.start + 1; i < features.end; i++) {
			if (/^\s*hooks\s*=/.test(lines[i])) {
				lines[i] = "hooks = true";
				sawHooks = true;
			} else if (/^\s*memories\s*=/.test(lines[i])) {
				lines[i] = "memories = false";
				sawMemories = true;
			}
		}
		const inserts = [];
		if (!sawHooks) inserts.push("hooks = true");
		if (!sawMemories) inserts.push("memories = false");
		if (inserts.length) lines.splice(features.start + 1, 0, ...inserts);
	}

	let next = lines.join("\n");
	if (!next.endsWith("\n")) next += "\n";
	const normalizedOriginal = original.endsWith("\n") ? original : `${original}\n`;
	return { toml: next, changed: next !== normalizedOriginal };
}

export function parseOnlyList(argv) {
	const i = argv.indexOf("--only");
	if (i < 0 || !argv[i + 1]) return null;
	return argv[i + 1].split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
}
