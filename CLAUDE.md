# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Companion OS runs AI companions as **long-lived local Claude Code CLI processes**. Each companion is a persona (system prompt + avatar) bound to a persistent `claude` process; conversations stream to a local web UI and survive restarts via session resume. Everything stays on the user's machine.

## Commands

```sh
node src/server.js        # run the server → http://127.0.0.1:4517
```

- **No `npm install`** — the project is deliberately zero-dependency (Node ≥ 20, ESM, `node:` built-ins only). Do not add npm dependencies or a build step without explicit direction.
- There is no test suite, linter, or build tooling. Verify changes by running the server and exercising the UI/API.
- Requires a locally installed, logged-in Claude Code CLI (`src/bridge/locate.js` probes for it; override with `COMPANION_CLAUDE_BIN`).

Env vars: `COMPANION_PORT` (default 4517), `COMPANION_CLAUDE_BIN`, `COMPANION_DATA_DIR` (default `~/.companion-os`), `COMPANION_DEBUG` (log child stderr).

## Architecture

```
web/ (vanilla JS UI) ◄─ REST + SSE ─► src/server.js ◄─ stream-json stdin/stdout ─► claude CLI (one process per companion)
```

- **`src/server.js`** — zero-dep HTTP server. Serves `web/` statically, exposes `/api/status`, `/api/companions` CRUD, and per-companion `/message` (POST, 202), `/events` (SSE), `/history`. Holds the `live` map (companion id → `{ session, subscribers }`); `getLive()` lazily creates sessions and wires session events to SSE broadcast + transcript persistence. PATCHing `persona`/`model`/`allowWebSearch` kills the live process so the next message respawns with new flags.
- **`src/bridge/session.js`** — `CompanionSession`, the heart of the project. Spawns `claude -p --input-format stream-json --output-format stream-json ...`, writes user messages as JSONL to stdin, parses JSONL events from stdout, and emits `status` / `delta` / `turn` / `stderr` / `exit`. Manages a message queue, in-flight tracking, and crash recovery.
- **`src/bridge/locate.js`** — finds the `claude` binary (env override → PATH → known install locations).
- **`src/store.js`** — persistence under `COMPANION_DATA_DIR`: `companions.json`, `transcripts/<id>.jsonl` (append-only chat log), `workspaces/<id>/` (empty cwd for each companion's process).
- **`web/`** — no framework, no build step. `app.js` talks to the REST API and one `EventSource` per active companion. Voice out uses browser `speechSynthesis`; the mic button is a placeholder for future voice input.

### Session lifecycle subtleties (easy to break)

- **Session identity**: a fresh companion pins its own UUID via `--session-id`; after the first successful turn the id is stored on the companion record, and any respawn uses `--resume <id>` to keep memory. A failed resume (nonzero exit before a completed turn) retries once from scratch. Inherited `CLAUDE_*_SESSION_ID` env vars are scrubbed from the child env so companions never adopt the server's own session id.
- **Readiness**: the CLI emits `system/init` only *after* reading the first stdin message, so sending must never gate on "ready" — `#drainQueue()` writes as soon as the process spawns. There is no bootstrap turn; warming a companion costs zero tokens.
- **Crash recovery**: if the process dies mid-turn, the in-flight message (`currentText`) is re-queued so the respawn retries it.

### Security invariants (do not weaken)

These are deliberate hardening decisions documented in the README — preserve them in any change:

- Companion sessions are sandboxed: file/shell/web tools are in `DISALLOWED_TOOLS` (including read-only ones like `Read`/`Glob`/`Grep`, which default permission mode would otherwise auto-allow). `WebSearch` is opt-in per companion. Each process runs in its own empty workspace dir.
- `--strict-mcp-config` with an empty `mcpServers` map — the user's own MCP servers must never leak into companion sessions.
- The server binds `127.0.0.1` only and rejects requests whose `Host`/`Origin` isn't local (`isLocalRequest`), blocking DNS rebinding and cross-site POSTs. Static file serving path-checks against `WEB_DIR`.

## Conventions

- ESM throughout (`"type": "module"`), `node:`-prefixed imports, private class methods (`#method`).
- Comments explain *why* (design rationale, CLI quirks), not what — match that style.
- API routes return JSON via the `json()` helper; request bodies are capped at 64 KB.
