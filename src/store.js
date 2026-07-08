// Persistence for companions + transcripts under ~/.companion-os/
//   companions.json          — companion records
//   transcripts/<id>.jsonl   — one JSON line per chat message
//   workspaces/<id>/         — empty cwd each companion's claude process runs in
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export const DATA_DIR = process.env.COMPANION_DATA_DIR ?? join(homedir(), '.companion-os');
const COMPANIONS_FILE = join(DATA_DIR, 'companions.json');

function ensureDirs() {
  mkdirSync(join(DATA_DIR, 'transcripts'), { recursive: true });
  mkdirSync(join(DATA_DIR, 'workspaces'), { recursive: true });
}

/** @returns {Array<object>} */
export function listCompanions() {
  ensureDirs();
  if (!existsSync(COMPANIONS_FILE)) return [];
  return JSON.parse(readFileSync(COMPANIONS_FILE, 'utf8'));
}

function saveAll(companions) {
  ensureDirs();
  writeFileSync(COMPANIONS_FILE, JSON.stringify(companions, null, 2));
}

export function createCompanion({ name, emoji, color, persona, model, allowWebSearch }) {
  const companions = listCompanions();
  const companion = {
    id: randomUUID(),
    name: String(name).slice(0, 60),
    emoji: String(emoji || '🤖').slice(0, 8),
    color: /^#[0-9a-fA-F]{6}$/.test(color || '') ? color : '#7c5cff',
    persona: String(persona).slice(0, 8000),
    model: model ? String(model).slice(0, 80) : null,
    allowWebSearch: Boolean(allowWebSearch),
    sessionId: null,
    createdAt: new Date().toISOString(),
  };
  companions.push(companion);
  saveAll(companions);
  return companion;
}

export function updateCompanion(id, patch) {
  const companions = listCompanions();
  const c = companions.find((c) => c.id === id);
  if (!c) return null;
  for (const key of ['name', 'emoji', 'color', 'persona', 'model', 'allowWebSearch', 'sessionId']) {
    if (key in patch) c[key] = patch[key];
  }
  saveAll(companions);
  return c;
}

export function deleteCompanion(id) {
  const companions = listCompanions();
  const idx = companions.findIndex((c) => c.id === id);
  if (idx === -1) return false;
  companions.splice(idx, 1);
  saveAll(companions);
  rmSync(transcriptPath(id), { force: true });
  rmSync(workspaceDir(id), { recursive: true, force: true });
  return true;
}

export function transcriptPath(id) {
  return join(DATA_DIR, 'transcripts', `${id}.jsonl`);
}

export function workspaceDir(id) {
  return join(DATA_DIR, 'workspaces', id);
}

export function appendTranscript(id, entry) {
  ensureDirs();
  appendFileSync(transcriptPath(id), JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
}

/** @returns {Array<object>} */
export function readTranscript(id, limit = 500) {
  const path = transcriptPath(id);
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, 'utf8').trim().split('\n').filter(Boolean);
  return lines.slice(-limit).map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return null;
    }
  }).filter(Boolean);
}
