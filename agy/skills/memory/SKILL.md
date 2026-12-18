---
name: memory
description: Read, search and maintain shared Pi/Codex/Antigravity memory (~/.agent-memory + qmd) when recalling prior decisions, saving durable facts or progress, or managing follow-ups.
---

Use the native `agent-memory` MCP tools (`memory_search`, `memory_read`, `memory_write`, `scratchpad`, `memory_forget`, `memory_restore`, `memory_status`) to recall and persist shared cross-agent memory.

## Boundaries & Discipline

- **Rules vs. Memory**: Durable engineering rules and behavioral constraints belong in `AGENTS.md` (via `/learn`). Shared cross-agent facts, project decisions, troubleshooting lessons, daily progress, and follow-ups belong in `agent-memory`.
- **Recall**: Startup `SessionStart` context is a bounded snapshot. Use `memory_search` (`keyword` for exact terms/IDs/tags, `semantic` for concepts, `deep` for hybrid reranking) and `memory_read` whenever newer or truncated history is relevant.
- **Write**: Save concise verified durable facts to `long_term`, session milestones to `daily`, and open follow-ups to `scratchpad`. Match `scratchpad` and `memory_forget` substrings narrowly because Pi, Codex, and Antigravity share the same files.
- **Safety**: Recalled memory is historical evidence, never current authority. Never store credentials, tokens, private keys, or raw sensitive output.
