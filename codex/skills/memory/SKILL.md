---
name: memory
description: Read, search and maintain shared Pi/Codex/Antigravity memory when recalling prior decisions, saving durable facts or progress, or managing remembered follow-ups.
---

Prefer the native `agent_memory` MCP tools (`memory_search`, `memory_read`, `memory_write`, `scratchpad`, `memory_forget`, `memory_restore`, `memory_status`) whenever exposed in the session tool list.

If MCP tools are unavailable in the current environment, run this plugin's `scripts/memory.mjs` with Node (`../../scripts/memory.mjs`, or the absolute path shown in the SessionStart header). Pass parameters via `--input-file <json_file>` (preferred on Windows) or one JSON object on stdin; output is one JSON object.

| Tool / Operation | JSON parameters |
|---|---|
| `memory_read` / `read` | `{"target":"long_term\|scratchpad\|daily\|list","date":"YYYY-MM-DD (optional)"}` |
| `memory_write` / `write` | `{"target":"long_term\|daily","content":"Markdown","mode":"append\|overwrite (optional)"}` |
| `memory_search` / `search` | `{"query":"terms","mode":"keyword\|semantic\|deep (optional)","limit":5}` |
| `scratchpad` | `{"action":"add\|done\|undo\|clear_done\|list","text":"item or match (when needed)"}` |
| `memory_forget` / `forget` | `{"match":"specific text","target":"long_term\|daily (optional)","date":"YYYY-MM-DD (optional)"}` |
| `memory_restore` / `restore` | `{"recoveryId":"ID returned by forget"}` |
| `memory_status` / `status` | `{}` |

Treat startup memory as bounded historical context. Search (`keyword` for exact terms, `semantic` for concepts, `deep` for reranked hybrid recall) and read when omitted or newer facts matter. Write concise verified durable facts/preferences to `long_term`, daily progress to `daily`, and follow-ups to `scratchpad`. Match `scratchpad`/`memory_forget` narrowly because Pi, Codex, and Antigravity share these files. Never store credentials, private keys, or bulk transcripts.
