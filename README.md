# Companion OS

AI companions backed by **long-lived local Claude Code sessions** — your model, your
account, your machine. No third-party inference, no remote tool server, no telemetry.

Each companion is a persona (system prompt + avatar) bound to a persistent
`claude` CLI process. Conversations stream token-by-token to a local web UI,
survive process restarts via session resume, and are stored only on your disk.

```
┌──────────────┐   REST + SSE    ┌──────────────┐  stream-json   ┌──────────────┐
│  Web UI      │ ◄─────────────► │  Node server │ ◄────────────► │  claude CLI  │
│  localhost   │                 │  (zero deps) │   (stdin/out)  │  per session │
└──────────────┘                 └──────────────┘                └──────────────┘
```

## Requirements

- Node.js ≥ 20
- [Claude Code](https://claude.com/claude-code) installed and logged in
  (companions run on your existing Claude subscription)

## Run

```sh
node src/server.js
# → http://127.0.0.1:4517
```

No `npm install` — there are no dependencies.

| Env var | Purpose |
|---|---|
| `COMPANION_PORT` | change port (default 4517) |
| `COMPANION_CLAUDE_BIN` | explicit path to the claude binary |
| `COMPANION_DATA_DIR` | data location (default `~/.companion-os`) |
| `COMPANION_DEBUG` | log claude stderr |

## How it works

The bridge (`src/bridge/session.js`) spawns one process per companion:

```
claude -p --input-format stream-json --output-format stream-json \
  --verbose --include-partial-messages \
  --strict-mcp-config --mcp-config '{"mcpServers":{}}' \
  --disallowedTools Bash,Edit,Write,... \
  --append-system-prompt <persona> [--session-id <uuid> | --resume <uuid>]
```

- **Persona** is injected with `--append-system-prompt` at spawn.
- **Readiness** costs zero tokens (no bootstrap turn); user messages are
  written to stdin as JSONL and replies stream back as deltas.
- **Memory** persists: each companion pins its own session UUID; if its process
  dies (or the server restarts), the next message respawns with `--resume`.
- **Transcripts** live in `~/.companion-os/transcripts/*.jsonl`.

## Security posture

This project was designed after studying a commercial app with the same shape,
and deliberately hardens the parts we didn't like:

- **Sessions are sandboxed by default.** File, shell, and web tools are
  explicitly disallowed (Claude Code auto-allows read-only file tools in
  default permission mode — we turn those off too). Each companion's process
  runs in its own empty workspace directory. Web search is opt-in per companion.
- **Your MCP servers are never leaked into companion sessions** —
  `--strict-mcp-config` with an empty server map, instead of merging your
  global config.
- **Loopback only + rebinding/CSRF guards.** The server binds `127.0.0.1` and
  rejects requests whose `Host`/`Origin` isn't local, so web pages and DNS
  rebinding can't reach the API.
- **Nothing leaves your machine** except Claude Code's own API traffic to
  Anthropic under your account.

## Voice

The message pipeline is turn-based and transport-agnostic on purpose:

- v1 ships **voice out** via the browser's `speechSynthesis` (the 🔊 toggle).
- Voice in (mic → STT) is the next milestone; the composer's mic button is the
  mount point.

## Roadmap

- [ ] Voice input (Web Speech API, then local Whisper)
- [ ] Per-companion long-term memory files (persona-curated notes)
- [ ] Desktop shell (Tauri) wrapping the same server
- [ ] Optional per-companion tool grants with explicit user consent
