import { build } from "esbuild";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const codexRoot = fileURLToPath(new URL("./", import.meta.url));
const repoRoot = path.join(codexRoot, "..");
const codexDist = path.join(codexRoot, "dist");
const agyRoot = path.join(repoRoot, "agy");
const agyDist = path.join(agyRoot, "dist");
const macRoot = path.join(repoRoot, "remote", "mac-ssh");
const macDist = path.join(macRoot, "dist");
const schema = path.join(codexRoot, "src", "pi-schema.ts");

function loadRepoDotEnv(envPath) {
	if (!fs.existsSync(envPath)) return;
	for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const clean = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
		const eq = clean.indexOf("=");
		if (eq <= 0) continue;
		const key = clean.slice(0, eq).trim();
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || process.env[key] !== undefined) continue;
		let val = clean.slice(eq + 1).trim();
		if (
			val.length >= 2 &&
			((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
		) {
			val = val.slice(1, -1);
		}
		process.env[key] = val;
	}
}

loadRepoDotEnv(path.join(repoRoot, ".env"));

fs.rmSync(codexDist, { recursive: true, force: true });
fs.rmSync(agyDist, { recursive: true, force: true });
fs.rmSync(macDist, { recursive: true, force: true });

const result = await build({
	entryPoints: ["memory", "memory-mcp", "session-start", "index-worker"].map((name) =>
		path.join(codexRoot, "src", `${name}.ts`),
	),
	outdir: path.join(codexDist, "scripts"),
	outExtension: { ".js": ".mjs" },
	bundle: true,
	splitting: true,
	format: "esm",
	platform: "node",
	target: "node22",
	metafile: true,
	plugins: [
		{
			name: "pi-schema-only",
			setup(builder) {
				builder.onResolve({ filter: /^@earendil-works\/pi-(ai|coding-agent)(\/compat)?$/ }, () => ({
					path: schema,
					sideEffects: false,
				}));
			},
		},
	],
});

for (const output of Object.keys(result.metafile.outputs)) {
	const source = fs.readFileSync(output, "utf8");
	if (/Pi lifecycle\/model API is unavailable|generateExitSummary|@earendil-works\/pi-(ai|coding-agent)/.test(source)) {
		throw new Error(`Pi runtime leaked into bundle: ${output}`);
	}
}

// 1. Assemble Codex plugin bundle (Codex requires compatibility manifest in .codex-plugin/plugin.json)
for (const name of [".codex-plugin", "hooks", "skills"]) {
	fs.cpSync(path.join(codexRoot, name), path.join(codexDist, name), { recursive: true });
}
fs.copyFileSync(path.join(repoRoot, "LICENSE"), path.join(codexDist, "LICENSE"));
fs.copyFileSync(path.join(repoRoot, "node_modules", "typebox", "license"), path.join(codexDist, "TYPEBOX-LICENSE"));

// 2. Assemble Antigravity native plugin bundle (root plugin.json + flat root hooks.json + mcp_config.json)
fs.mkdirSync(agyDist, { recursive: true });
fs.cpSync(path.join(codexDist, "scripts"), path.join(agyDist, "scripts"), { recursive: true });
for (const name of ["plugin.json", "hooks.json", "skills"]) {
	fs.cpSync(path.join(agyRoot, name), path.join(agyDist, name), { recursive: true });
}
const agyPluginRoot = (
	process.env.AGY_PLUGIN_DIR?.trim() || path.join(os.homedir(), ".gemini", "config", "plugins", "agent-memory")
).replace(/\\/g, "/");
const mcpTemplate = fs.readFileSync(path.join(agyRoot, "mcp_config.json"), "utf8");
fs.writeFileSync(
	path.join(agyDist, "mcp_config.json"),
	mcpTemplate.replace(/__AGY_PLUGIN_ROOT__/g, agyPluginRoot),
	"utf8",
);
fs.copyFileSync(path.join(repoRoot, "LICENSE"), path.join(agyDist, "LICENSE"));
fs.copyFileSync(path.join(repoRoot, "node_modules", "typebox", "license"), path.join(agyDist, "TYPEBOX-LICENSE"));

// 3. Assemble Satellite remote SSH client bundle (LF-normalized shell & TS/ESM files)
fs.mkdirSync(macDist, { recursive: true });
for (const name of [
	"install-mac.sh",
	"uninstall-mac.sh",
	"session-start-ssh.sh",
	"setup-mac-hosts.mjs",
	"agent-memory-ssh.ts",
]) {
	const raw = fs.readFileSync(path.join(macRoot, name), "utf8").replace(/\r\n/g, "\n");
	fs.writeFileSync(path.join(macDist, name), raw, "utf8");
}
const skillMd = fs.readFileSync(path.join(agyRoot, "skills", "memory", "SKILL.md"), "utf8").replace(/\r\n/g, "\n");
fs.writeFileSync(path.join(macDist, "SKILL.md"), skillMd, "utf8");
const guideMd = fs.readFileSync(path.join(repoRoot, "docs", "MEMORY-BRAIN-GUIDE.md"), "utf8").replace(/\r\n/g, "\n");
fs.writeFileSync(path.join(macDist, "MEMORY-BRAIN-GUIDE.md"), guideMd, "utf8");

console.log(`Built Codex, Antigravity & Satellite SSH memory bundles:\n  - ${codexDist}\n  - ${agyDist}\n  - ${macDist}`);
