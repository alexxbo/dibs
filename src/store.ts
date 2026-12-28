// Where dibs keeps the releases it downloads for itself, and which of them runs. bin.ts loads this before any other module of the
// package. The dibs that Homebrew or npm installed reads this layout for as long as it stays installed, so `current` and
// dist/cli.js keep their names.
import { readFileSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Not in $DIBS_HOME: a sandboxed agent may write there, and what is here runs.
export const store = (): string => join(homedir(), 'Library', 'Application Support', 'dibs');
export const versionDir = (version: string): string => join(store(), 'versions', version);

// src/ and dist/ both sit one folder below package.json.
export const ownVersion = (): string => JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export const isVersion = (v: unknown): v is string => typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v);

export function newer(latest: string, own: string): boolean {
  const [a, b] = [latest, own.split('-')[0]!].map((v) => v.split('.').map(Number));
  const i = a!.findIndex((n, at) => n !== b![at]);
  return i < 0 ? own.includes('-') : a![i]! > b![i]!;
}

// The command of the downloaded release that is newer than this install, else null. A build from source runs only itself.
export function switchedCli(): string | null {
  try {
    const own = ownVersion();
    const version = basename(readlinkSync(join(store(), 'current')));
    return own !== '0.0.0-dev' && isVersion(version) && newer(version, own) ? pathToFileURL(join(versionDir(version), 'dist', 'cli.js')).href : null;
  } catch {
    return null;
  }
}
