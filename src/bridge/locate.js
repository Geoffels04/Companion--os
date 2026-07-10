// Locate the user's Claude Code CLI binary.
// Probe order mirrors what well-behaved wrappers do: explicit env override,
// PATH lookup, then the usual install locations.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const PROBE_PATHS = () => [
  join(homedir(), '.local', 'bin', 'claude'), // native installer (current default)
  join(homedir(), '.claude', 'local', 'claude'),
  join(homedir(), '.claude', 'local', 'bin', 'claude'),
  join(homedir(), '.claude', 'bin', 'claude'),
  '/opt/homebrew/bin/claude',
  '/usr/local/bin/claude',
  '/usr/bin/claude',
  join(homedir(), '.npm-global', 'bin', 'claude'),
  join(homedir(), '.bun', 'bin', 'claude'),
  join(homedir(), 'node_modules', '.bin', 'claude'),
];

/** @returns {{ path: string, version: string } | null} */
export function locateClaude() {
  const checked = [];

  const candidates = [];
  if (process.env.COMPANION_CLAUDE_BIN) candidates.push(process.env.COMPANION_CLAUDE_BIN);

  // PATH lookup
  try {
    const found = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['claude'], {
      encoding: 'utf8',
    })
      .split('\n')[0]
      .trim();
    if (found) candidates.push(found);
  } catch {
    /* not on PATH */
  }

  candidates.push(...PROBE_PATHS());

  for (const path of candidates) {
    checked.push(path);
    if (!existsSync(path)) continue;
    try {
      const version = execFileSync(path, ['--version'], { encoding: 'utf8', timeout: 10_000 }).trim();
      return { path, version };
    } catch {
      /* exists but not runnable; keep probing */
    }
  }
  return null;
}
