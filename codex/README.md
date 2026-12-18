# Unified Agent Memory (Pi + Codex + Antigravity)

A fork adaptation of `pi-memory` unifying **Pi**, **Codex CLI / App**, and **Antigravity (`agy` CLI & Orca sessions)** across a central **Memory Brain（主脑）** and SSH-connected **Satellites（卫星端）** backed by one Markdown store (`~/.agent-memory/`) and one `qmd` search collection (`pi-memory`).

- Full Chinese operations & multi-device handbook: [docs/MEMORY-BRAIN-GUIDE.md](../docs/MEMORY-BRAIN-GUIDE.md)
- Machine-local overrides template (`.env`, gitignored): [.env.example](../.env.example)

All seven memory operations (`memory_read`, `memory_write`, `memory_search`, `scratchpad`, `memory_forget`, `memory_restore`, `memory_status`), cross-process file locking (`.memory-write.lock`), atomic temp-file replacement, and best-effort credential guards come from `index.ts`. Host adapters add:

- **`scripts/memory-mcp.mjs`**: Zero-SDK native stdio MCP server (NDJSON & `Content-Length` byte framing, Codex `_meta` keepalive compatibility, Go `null` field tolerance, server-bound `--harness` provenance stamps, and rotating audit logging).
- **`scripts/session-start.mjs`**: Read-only bounded startup snapshot injector supporting Codex (`hookSpecificOutput.additionalContext`), Antigravity (`--format agy` Fail-open `injectSteps`), and remote Satellites (`--remote`, `--format pi`).
- **`scripts/index-worker.mjs`**: Cross-host single-instance (`<memoryDir>/.index-state/worker.lock`) coalescing worker running `qmd update → embed`, a 6-hour cooldown `qmd cleanup`, and automatic 7-day / >200-file pruning of old UUID job logs.
- **`scripts/memory.mjs`**: CLI adapter supporting `--input-file <path>`, `--harness <codex|agy|pi>`, `--session-id <id>`, or stdin JSON.

## Build and test (Memory Brain)

Requires Node >=22.19 (tested on 24.12), installed `qmd` for search, Codex CLI (tested on 0.166.0–0.177.4), and Antigravity CLI (tested on 1.5.26).

```bash
npm ci --ignore-scripts
npm run build
npm run build:codex
npm run test:codex
npm run lint
python -m unittest discover -s codex/test -p test_migrate.py
```

Run the upstream unit suite and core lock/secret tests with Bun: `bun test test/unit.test.ts test/codex-core.test.ts`. Build outputs are generated into `codex/dist/` (Codex plugin bundle), `agy/dist/` (Antigravity native plugin bundle, with `__AGY_PLUGIN_ROOT__` expanded from `AGY_PLUGIN_DIR` in `.env` or `~/.gemini/config/plugins/agent-memory`), and `remote/mac-ssh/dist/` (LF-normalized Satellite client kit); none ship any Pi runtime or model authentication dependency.

## Shared directory, locking, index state, and logs

```text
~/.agent-memory/
  MEMORY.md
  SCRATCHPAD.md
  daily/YYYY-MM-DD.md
  recovery/*.json
  .memory-write.lock      (ephemeral cross-process write lock)
  .index-state/           (shared across hosts; ignored by qmd dot:false)
    worker.lock
    pending.json
    last-cleanup.json
    mcp.jsonl             (privacy-safe audit log; auto-rotates to mcp.jsonl.1 at 2 MiB)
    <uuid>.json/.log      (per-job index logs; auto-pruned after 7 days / >200 files)
```

Resolution order: `AGENT_MEMORY_DIR` → `CODEX_MEMORY_DIR` → `PI_MEMORY_DIR` → `~/.agent-memory/`. Provenance comments distinguish writers (`[c<hash7>]` for Codex, `[a<hash7>]` for Antigravity, 8-char session ID or `[p<hash7>]` for Pi).

- **Memory Brain audit log**: `<stateDir>/mcp.jsonl` records `mcp_init`, `tool_call` (timing, harness, transport `local`/`ssh`, `target`/`mode`/`action`/`indexStatus`, never raw memory `content` or `query`), `rpc_error`, `session_start`, and `index_maintenance` events, rotating to `mcp.jsonl.1` at 2 MiB. Background maintenance automatically prunes `<uuid>.json`/`.log` job files older than 7 days (or excess beyond 200 files).
- **Satellite SSH client log**: `~/.agent-memory-remote/client.log` records SSH Fail-open degradation and disconnection errors (`session-start-snapshot`, `mcp-disconnect`, `tool-error`) with automatic trimming/rotation so away-from-home troubleshooting stays self-contained without ever logging memory contents.

Note on upstream Pi snapshot mode: `1e276a76` keeps `PI_MEMORY_SNAPSHOT=stable` byte-fixed within a Pi session to preserve local KV caches (refreshing on `memory_forget`, `memory_restore`, and `session_before_compact`); set `PI_MEMORY_SNAPSHOT=refresh` if per-checkpoint refresh on `long_term` writes is desired.

## Installation

### Memory Brain (host storing `~/.agent-memory/` & `qmd`)

1. **Pi**: Sync `index.ts` to `~/.pi/agent/npm/node_modules/pi-memory/index.ts` so Pi shares `.memory-write.lock` and atomic replacement. Point `~/.pi/agent/memory` (or `PI_MEMORY_DIR`) to `~/.agent-memory`.
2. **Codex**:
   - After building on the Brain, register the local marketplace once (`codex plugin marketplace add .` from the repo root), then run `codex plugin add codex-memory@pi-memory-local`. Satellites use the installer's SSH marketplace instead.
   - On both hosts, review startup consent or run `/hooks` in the official Codex CLI. Open `SessionStart`, select `Loading shared memory` from `codex-memory@pi-memory-local`, inspect the command and press `t` **on that handler only** if approval is needed. Do not use Trust All. Installers never grant approval; `needs-action` requests manual verification, not necessarily a new approval.
   - Open a fresh session in the actual client (a new Chat tab in Orca). Check for hook errors and ask it to report only the shared memory section headings it received at startup, without tools or memory contents. A successful install, `hooks/list` or MCP connection alone does not establish injection.
   - Register `[mcp_servers.agent_memory]` in `~/.codex/config.toml` pointing to `node <plugin>/scripts/memory-mcp.mjs --harness codex`. Keep `features.memories = false`.
3. **Antigravity (`agy` CLI & Orca sessions hosted on the Memory Brain)**:
   - Copy `agy/dist/` as real files/directories into `~/.gemini/config/plugins/agent-memory/` (after `npm run build:codex` expands `__AGY_PLUGIN_ROOT__`).
   - `agy plugin list` reports `agent-memory (enabled, 0.2.0)` with `1 skill, 1 MCP server, 1 hook`. High-frequency tools (`memory_search`, `memory_write`, `memory_read`, `scratchpad`) are configured `eager: true`; low-frequency maintenance tools (`memory_forget`, `memory_restore`, `memory_status`) remain lazy-loaded.

### Satellite (macOS / Linux remote laptop connecting over SSH; zero `qmd`, zero models)

1. Ensure key-based SSH works non-interactively to your Memory Brain (`ssh -T -o BatchMode=yes <memory-brain> "node -v"`).
2. Clone or update this repository on the Satellite and run directly (no `npm install` or build required):
   ```bash
   bash remote/install-satellite.sh <memory-brain>
   ```
   Or copy `.env.example` to `.env`, set `AGENT_MEMORY_SSH_TARGET=<memory-brain>`, and run `bash remote/install-satellite.sh`.
3. The installer auto-detects the Memory Brain scripts directory over SSH (override with `--remote-scripts-dir` or `AGENT_MEMORY_REMOTE_SCRIPTS_DIR` if needed), verifies MCP + `SessionStart` over SSH, and configures `~/.gemini/config/plugins/agent-memory` (`agy` / local Orca sessions), `~/.codex/config.toml` + `codex-memory` SSH `SessionStart` hook, and `~/.pi/agent/extensions/agent-memory-ssh.ts` (all 7 native tools + `before_agent_start` snapshot, strictly Fail-open when offline).

## Rollback

- **Satellite**: Run `bash remote/uninstall-satellite.sh` (or `bash ~/.agent-memory-remote/uninstall-mac.sh`).
- **Memory Brain** (if backups exist under `~/AppData/Local/codex-memory/backups/<timestamp>/` or your backup folder):
  1. **Antigravity**: Remove `~/.gemini/config/plugins/agent-memory/`.
  2. **Codex**: Restore `config.toml` (removing `[mcp_servers.agent_memory]`) and plugin cache from backup, or disable `codex-memory@pi-memory-local`.
  3. **Pi**: Restore `index.ts` in the local `pi-memory` package directory.
  Keep `~/.agent-memory/` intact so no newer memories are lost.
