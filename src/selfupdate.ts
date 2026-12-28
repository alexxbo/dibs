// dibs replaces itself: it downloads a release into its own folder and moves the `current` link there once nobody holds a lease.
// One process at a time downloads or switches, under lockStore.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { bootedSims, listeningPorts } from './devices.ts';
import { slots, type Slot } from './pools.ts';
import { list, openRegistry, realDeps, tx, type Lease } from './registry.ts';
import { refreshSkills, shippedSkill } from './skill.ts';
import { newer, ownVersion, store, versionDir } from './store.ts';

// The file Homebrew installs from, so dibs never offers a version that brew does not have.
const FORMULA = 'https://raw.githubusercontent.com/alexxbo/homebrew-tap/main/Formula/dibs.rb';
const RELEASE_URL = /^ {2}url "https:\/\/github\.com\/alexxbo\/dibs\/releases\/download\/v(\d+\.\d+\.\d+)\/dibs-cli-\1\.tgz"$/m;
const SHA256 = /^ {2}sha256 "([0-9a-f]{64})"$/m;

export type Release = { version: string; sha256: string };
export type Holders = { leases: Lease[]; pools: Slot[] };
// `home`: the registry whose leases hold the switch back.
// `from`: set from before the switch until the switch has been noted, so that an interrupted update can still be said.
export type Pending = { version: string; by: 'auto' | 'person'; home: string; from?: string };
export type Updated = { from: string; to: string; skill: boolean };

// The error names the address and the cause, which fetch alone leaves out of its "fetch failed".
async function get(url: string, timeoutMs: number): Promise<Buffer> {
  try {
    const res = await fetch(url, { headers: { 'user-agent': 'dibs' }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  } catch (e) {
    const { cause, message } = e as Error & { cause?: { message?: string; code?: string } };
    throw new Error(`could not download ${url}: ${cause?.message || cause?.code || message}`);
  }
}

export async function latestRelease(): Promise<Release | null> {
  const text = (await get(FORMULA, 10_000)).toString();
  const version = RELEASE_URL.exec(text)?.[1];
  const sha256 = SHA256.exec(text)?.[1];
  return version && sha256 ? { version, sha256 } : null;
}

// A lock that the kernel drops with its process, so a killed holder leaves nothing to clean up. Null: another process holds it.
export function lock(file: string, waitMs: number): (() => void) | null {
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA busy_timeout = ${waitMs}`);
    db.exec('BEGIN EXCLUSIVE');
    return () => db.close();
  } catch {
    db.close();
    return null;
  }
}

export function lockStore(waitMs: number): (() => void) | null {
  mkdirSync(store(), { recursive: true, mode: 0o700 });
  return lock(join(store(), 'update.lock'), waitMs);
}

export function readStore<T>(name: string): T | null {
  try {
    return JSON.parse(readFileSync(join(store(), name), 'utf8')) as T;
  } catch {
    return null;
  }
}

export function writeStore(name: string, value: unknown): void {
  mkdirSync(store(), { recursive: true, mode: 0o700 });
  const tmp = join(store(), `${name}.tmp-${process.pid}`);
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, join(store(), name));
}

export const dropStore = (name: string): void => rmSync(join(store(), name), { force: true });

const entries = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir) : []);

// What a killed download or switch left. Only these two: the holder of the store lock alone writes them, while the other
// temporary files of the store belong to writers that take no lock.
function sweepLeftovers(): void {
  for (const [dir, leftover] of [[join(store(), 'versions'), /\.tmp-\d+$/], [store(), /^current\.tmp-\d+$/]] as const) {
    for (const name of entries(dir)) if (leftover.test(name)) rmSync(join(dir, name), { recursive: true, force: true });
  }
}

// Whether the release in `dir` loads and names `version`. The variable keeps the probe itself from looking for updates.
function starts(dir: string, version: string): boolean {
  try {
    const answer = execFileSync(process.execPath, [join(dir, 'dist', 'bin.js'), '--version'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000, cwd: '/', env: { ...process.env, DIBS_NO_UPDATE_CHECK: '1' },
    });
    return answer.trim() === version;
  } catch {
    return false;
  }
}

// Downloads a release beside the others and renames it into place once its checksum is that of the formula and it starts, so a
// folder with a version for its name is always whole. The checksum stays in the folder: a release replaced under the same
// version is downloaded again. The caller holds the store lock.
export async function stage({ version, sha256 }: Release): Promise<void> {
  sweepLeftovers();
  const dir = versionDir(version);
  const sumFile = join(dir, '.sha256');
  if (existsSync(sumFile) && readFileSync(sumFile, 'utf8') === sha256 && starts(dir, version)) return;
  const url = `https://github.com/alexxbo/dibs/releases/download/v${version}/dibs-cli-${version}.tgz`;
  const tarball = await get(url, 60_000);
  const got = createHash('sha256').update(tarball).digest('hex');
  if (got !== sha256) throw new Error(`${url} has sha256 ${got}, the Homebrew formula says ${sha256}: nothing is installed`);
  const tmp = `${dir}.tmp-${process.pid}`;
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  try {
    execFileSync('/usr/bin/tar', ['-xzf', '-', '-C', tmp, '--strip-components', '1'], { input: tarball, stdio: ['pipe', 'ignore', 'pipe'] });
    if (!starts(tmp, version)) throw new Error(`dibs ${version} does not start with Node.js ${process.versions.node}: nothing is installed`);
    writeFileSync(join(tmp, '.sha256'), sha256);
    rmSync(dir, { recursive: true, force: true });
    renameSync(tmp, dir);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// Moves `current` to `version` unless somebody holds a lease, a pool slot or an open call: then it answers with the holders.
// Looked at and switched under the write lock of the registry, so no take comes between. The caller holds the store lock.
export function switchTo(home: string, version: string): Holders | null {
  const db = openRegistry(home);
  try {
    // Drops dead owners first, as dibs list does, so that a killed process holds nothing back.
    const deps = realDeps(bootedSims, listeningPorts);
    list(db, deps);
    slots(db);
    const link = join(store(), 'current');
    const before = currentVersion();
    const held = tx(db, (): Holders | null => {
      if (['leases', 'pool_slots', 'open_calls'].some((t) => db.prepare(`SELECT 1 FROM ${t} LIMIT 1`).get())) {
        return { leases: db.prepare('SELECT * FROM leases ORDER BY resource').all() as Lease[], pools: db.prepare('SELECT * FROM pool_slots ORDER BY pool, started_at').all() as Slot[] };
      }
      const tmp = `${link}.tmp-${process.pid}`;
      rmSync(tmp, { force: true });
      symlinkSync(join('versions', version), tmp);
      renameSync(tmp, link);
      return null;
    });
    if (held) return held;
    // The one before stays: a command that started on it may still load a file of it.
    for (const name of entries(join(store(), 'versions'))) {
      if (name !== version && name !== before) rmSync(versionDir(name), { recursive: true, force: true });
    }
    return null;
  } finally {
    db.close();
  }
}

function currentVersion(): string | null {
  try {
    return basename(readlinkSync(join(store(), 'current')));
  } catch {
    return null;
  }
}

// Brings the untouched skill folders to the skill in `shipped`, then drops pending.json. While a folder cannot be written, the
// file stays and a later command tries again. True: a folder was replaced.
export function settle({ version, by, home }: Pending, shipped: string): boolean {
  const { replaced, failed } = refreshSkills(shipped);
  if (failed) writeStore('pending.json', { version, by, home });
  else dropStore('pending.json');
  return replaced > 0;
}

// Switches to a staged release and brings the skill folders with it. pending.json is written first and dropped last, so that a
// process killed on the way leaves a later command to finish. The caller holds the store lock.
export function install({ version, by, home }: Pending): { held: Holders } | { updated: Updated } {
  const from = ownVersion();
  writeStore('pending.json', { version, by, home, from });
  const held = switchTo(home, version);
  if (held) {
    writeStore('pending.json', { version, by, home });
    return { held };
  }
  return { updated: { from, to: version, skill: settle({ version, by, home }, join(versionDir(version), 'skills', 'dibs')) } };
}

// The staged release that waits for this registry, if any.
export function waiting(home: string): Pending | null {
  const p = readStore<Pending>('pending.json');
  return p && p.home === home && newer(p.version, ownVersion()) && existsSync(versionDir(p.version)) ? p : null;
}
