// CompanionSession — one long-lived Claude Code process per companion.
//
// Design notes (informed by studying Zoey OS's claude-bridge, then hardening it):
//  - stream-json in/out: the process stays alive across turns; we write user
//    messages as JSONL to stdin and parse JSONL events from stdout.
//  - Readiness is detected from the `system/init` event — no bootstrap turn,
//    so warming a companion costs zero tokens.
//  - Isolation is stricter than Zoey's:
//      * `--strict-mcp-config` with an empty server map, so the user's own
//        MCP servers are NEVER merged into companion sessions.
//      * file/shell tools are explicitly disallowed (default permission mode
//        auto-allows read-only file tools, which we don't want).
//      * each companion runs in its own empty workspace directory.
//  - Persona is injected with `--append-system-prompt` at spawn.
//  - `session_id` is captured so a crashed/killed process can be respawned
//    with `--resume` and keep its memory.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync } from 'node:fs';

const DISALLOWED_TOOLS = [
  'Bash', 'Edit', 'Write', 'NotebookEdit', 'Read', 'Glob', 'Grep',
  'Task', 'WebFetch', 'KillShell', 'TodoWrite',
];

/**
 * @typedef {Object} SessionOptions
 * @property {string} claudePath  absolute path to the claude binary
 * @property {string} workspaceDir  empty per-companion cwd
 * @property {string} persona  system-prompt persona text
 * @property {string} [model]  model override
 * @property {boolean} [allowWebSearch]
 * @property {string} [resumeSessionId]  resume a previous conversation
 */
export class CompanionSession extends EventEmitter {
  /** @param {SessionOptions} opts */
  constructor(opts) {
    super();
    this.opts = opts;
    this.status = 'offline'; // offline | spawning | ready | thinking | error
    this.sessionId = opts.resumeSessionId ?? null;
    this.proc = null;
    this.buf = '';
    this.turnText = '';
    this.queue = [];
    this.inFlight = false;
    this.currentText = null; // in-flight user message, re-queued if the process dies mid-turn
    this.resumedThisSpawn = false; // true until --resume produces a successful turn
  }

  #setStatus(status, detail) {
    this.status = status;
    this.emit('status', { status, detail });
  }

  start() {
    if (this.proc) return;
    this.#setStatus('spawning');

    mkdirSync(this.opts.workspaceDir, { recursive: true });

    const disallowed = [...DISALLOWED_TOOLS];
    if (!this.opts.allowWebSearch) disallowed.push('WebSearch');
    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--strict-mcp-config',
      '--mcp-config', JSON.stringify({ mcpServers: {} }),
      '--disallowedTools', disallowed.join(','),
      '--append-system-prompt', this.opts.persona,
    ];
    if (this.opts.allowWebSearch) args.push('--allowedTools', 'WebSearch');
    if (this.opts.model) args.push('--model', this.opts.model);
    if (this.sessionId) {
      args.push('--resume', this.sessionId);
      this.resumedThisSpawn = true;
    } else {
      // Pin a companion-specific session id so histories can never collide,
      // even where ambient environment would otherwise assign one.
      this.sessionId = randomUUID();
      args.push('--session-id', this.sessionId);
    }

    // Scrub inherited session-identity vars: if the server itself runs under a
    // Claude Code session, the child would otherwise adopt ITS session id and
    // corrupt --resume for every companion.
    const env = { ...process.env };
    delete env.CLAUDE_CODE_SESSION_ID;
    delete env.CLAUDE_SESSION_ID;
    delete env.CLAUDE_CODE_CHILD_SESSION;

    this.proc = spawn(this.opts.claudePath, args, {
      cwd: this.opts.workspaceDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    });

    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => this.#onStdout(chunk));
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (chunk) => this.emit('stderr', chunk));

    this.proc.on('exit', (code, signal) => {
      this.proc = null;
      this.inFlight = false;
      // Died mid-turn? Put the message back so a respawn retries it.
      if (this.currentText != null) {
        this.queue.unshift(this.currentText);
        this.currentText = null;
      }
      // A failed --resume (expired/unknown session) exits nonzero before ever
      // completing a turn: retry once from scratch rather than staying dead.
      if (this.resumedThisSpawn && code !== 0) {
        this.resumedThisSpawn = false;
        this.sessionId = null;
        this.emit('stderr', '[bridge] resume failed, starting a fresh session\n');
        this.start();
        return;
      }
      this.#setStatus('offline', { code, signal });
      this.emit('exit', { code, signal });
    });

    this.proc.on('error', (err) => {
      this.#setStatus('error', String(err));
    });

    // stdin is writable as soon as the process spawns; anything queued before
    // start() (e.g. the message that triggered a lazy respawn) goes out now.
    this.#drainQueue();
  }

  #onStdout(chunk) {
    this.buf += chunk;
    let nl;
    while ((nl = this.buf.indexOf('\n')) !== -1) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue; // non-JSON noise on stdout; ignore
      }
      this.#onEvent(ev);
    }
  }

  #onEvent(ev) {
    // The pinned/resumed id is authoritative; only adopt the event id if we
    // somehow have none (ambient environments can report a foreign id).
    if (ev.session_id && !this.sessionId) this.sessionId = ev.session_id;

    switch (ev.type) {
      case 'system':
        // NB: the CLI emits `init` only after reading the first stdin message,
        // so readiness must not gate the first send (see #drainQueue).
        if (ev.subtype === 'init' && !this.inFlight) this.#setStatus('ready');
        break;

      case 'stream_event': {
        const e = ev.event;
        if (e?.type === 'content_block_delta' && e.delta?.type === 'text_delta') {
          this.turnText += e.delta.text;
          this.emit('delta', e.delta.text);
        }
        break;
      }

      case 'result': {
        const text = ev.result ?? this.turnText;
        this.turnText = '';
        this.inFlight = false;
        this.currentText = null;
        this.resumedThisSpawn = false; // resume (if any) worked
        this.#setStatus('ready');
        this.emit('turn', {
          text,
          isError: ev.is_error ?? ev.subtype !== 'success',
          costUsd: ev.total_cost_usd ?? null,
          durationMs: ev.duration_ms ?? null,
          sessionId: this.sessionId,
        });
        this.#drainQueue();
        break;
      }
    }
  }

  /** Send a user message; queued if a turn is already in flight. */
  sendMessage(text) {
    this.queue.push(text);
    if (!this.proc) this.start(); // lazily (re)spawn, resuming if we have a session id
    else this.#drainQueue();
  }

  #drainQueue() {
    if (this.inFlight || this.queue.length === 0 || !this.proc) return;
    const text = this.queue.shift();
    this.turnText = '';
    this.inFlight = true;
    this.currentText = text;
    this.#setStatus('thinking');
    this.proc.stdin.write(
      JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n',
    );
  }

  kill() {
    if (!this.proc) return;
    this.queue = [];
    this.proc.kill('SIGTERM');
    this.proc = null;
    this.#setStatus('offline');
  }
}
