// Companion OS server — zero-dependency Node HTTP server.
//
//   node src/server.js          → http://127.0.0.1:4517
//
// Serves the web UI and a small REST + SSE API. Binds to loopback only and
// validates Host/Origin headers (blocks DNS-rebinding and cross-site POSTs
// from random web pages to localhost).
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { locateClaude } from './bridge/locate.js';
import { CompanionSession } from './bridge/session.js';
import * as store from './store.js';

const PORT = Number(process.env.COMPANION_PORT ?? 4517);
const HOST = '127.0.0.1';
const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');

const claude = locateClaude();
if (!claude) {
  console.error(
    'Claude Code binary not found in the usual locations.\n' +
    'Fix: start the server with your shell\'s own path to claude:\n\n' +
    '  COMPANION_CLAUDE_BIN=$(which claude) node src/server.js\n\n' +
    'Or install Claude Code: https://claude.com/claude-code',
  );
  process.exit(1);
}
console.log(`[companion-os] using ${claude.path} (${claude.version})`);

/** Live session + SSE subscribers per companion id. */
const live = new Map(); // id -> { session, subscribers: Set<res> }

function getLive(companion) {
  let entry = live.get(companion.id);
  if (entry) return entry;

  const session = new CompanionSession({
    claudePath: claude.path,
    workspaceDir: store.workspaceDir(companion.id),
    persona: companion.persona,
    model: companion.model ?? undefined,
    allowWebSearch: companion.allowWebSearch,
    resumeSessionId: companion.sessionId ?? undefined,
  });
  entry = { session, subscribers: new Set() };
  live.set(companion.id, entry);

  const broadcast = (event, data) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of entry.subscribers) res.write(frame);
  };

  session.on('status', (s) => broadcast('status', s));
  session.on('delta', (text) => broadcast('delta', { text }));
  session.on('turn', (turn) => {
    store.appendTranscript(companion.id, {
      role: 'assistant',
      text: turn.text,
      costUsd: turn.costUsd,
      isError: turn.isError,
    });
    if (turn.sessionId) store.updateCompanion(companion.id, { sessionId: turn.sessionId });
    broadcast('turn', turn);
  });
  session.on('stderr', (text) => process.env.COMPANION_DEBUG && process.stderr.write(`[${companion.name}] ${text}`));

  return entry;
}

// ---------------------------------------------------------------------------
// HTTP plumbing

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 64 * 1024) throw new Error('body too large');
  }
  return raw ? JSON.parse(raw) : {};
}

function isLocalRequest(req) {
  const host = (req.headers.host ?? '').split(':')[0];
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) return false;
  const origin = req.headers.origin;
  if (origin) {
    try {
      const o = new URL(origin);
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(o.hostname)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

const server = createServer(async (req, res) => {
  try {
    if (!isLocalRequest(req)) return json(res, 403, { error: 'local requests only' });

    const url = new URL(req.url, `http://${req.headers.host}`);
    const path = url.pathname;

    // --- static UI ---
    if (req.method === 'GET' && !path.startsWith('/api/')) {
      const file = path === '/' ? 'index.html' : path.slice(1);
      const full = join(WEB_DIR, file);
      if (!full.startsWith(WEB_DIR) || !existsSync(full)) return json(res, 404, { error: 'not found' });
      res.writeHead(200, { 'content-type': MIME[extname(full)] ?? 'application/octet-stream' });
      return res.end(readFileSync(full));
    }

    // --- API ---
    if (path === '/api/status' && req.method === 'GET') {
      return json(res, 200, {
        claude: claude,
        companions: store.listCompanions().length,
        activeSessions: [...live.values()].filter((e) => e.session.status !== 'offline').length,
      });
    }

    if (path === '/api/companions' && req.method === 'GET') {
      const companions = store.listCompanions().map((c) => ({
        ...c,
        status: live.get(c.id)?.session.status ?? 'offline',
      }));
      return json(res, 200, companions);
    }

    if (path === '/api/companions' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.name || !body.persona) return json(res, 400, { error: 'name and persona are required' });
      return json(res, 201, store.createCompanion(body));
    }

    const m = path.match(/^\/api\/companions\/([0-9a-f-]{36})(\/(message|events|history))?$/);
    if (m) {
      const [, id, , action] = m;
      const companion = store.listCompanions().find((c) => c.id === id);
      if (!companion) return json(res, 404, { error: 'no such companion' });

      if (!action && req.method === 'PATCH') {
        const body = await readBody(req);
        const updated = store.updateCompanion(id, body);
        // persona/model/tool changes require a fresh process
        const entry = live.get(id);
        if (entry && ('persona' in body || 'model' in body || 'allowWebSearch' in body)) {
          entry.session.kill();
          live.delete(id);
        }
        return json(res, 200, updated);
      }

      if (!action && req.method === 'DELETE') {
        live.get(id)?.session.kill();
        live.delete(id);
        store.deleteCompanion(id);
        return json(res, 200, { ok: true });
      }

      if (action === 'history' && req.method === 'GET') {
        return json(res, 200, store.readTranscript(id));
      }

      if (action === 'message' && req.method === 'POST') {
        const body = await readBody(req);
        const text = String(body.text ?? '').trim();
        if (!text) return json(res, 400, { error: 'text is required' });
        store.appendTranscript(id, { role: 'user', text });
        getLive(companion).session.sendMessage(text);
        return json(res, 202, { ok: true });
      }

      if (action === 'events' && req.method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        const entry = getLive(companion);
        entry.subscribers.add(res);
        res.write(`event: status\ndata: ${JSON.stringify({ status: entry.session.status })}\n\n`);
        const keepalive = setInterval(() => res.write(': ping\n\n'), 25_000);
        req.on('close', () => {
          clearInterval(keepalive);
          entry.subscribers.delete(res);
        });
        return;
      }
    }

    return json(res, 404, { error: 'not found' });
  } catch (err) {
    return json(res, 500, { error: String(err?.message ?? err) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[companion-os] ready → http://${HOST}:${PORT}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    for (const { session } of live.values()) session.kill();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
