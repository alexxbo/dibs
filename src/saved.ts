import type { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Device } from './inventory.ts';
import { deviceKeys } from './catalog.ts';
import { MachineError } from './errors.ts';
import { avdNameOf, type BootIo } from './boot.ts';
import { bootRows, type BootRow } from './lifecycle.ts';
import type { Lease, Owner } from './registry.ts';

// The state `dibs save` writes and `--boot --saved` loads, one per way dibs starts an emulator: without a window it renders
// with swiftshader, with one as the AVD says. The emulator deletes a state that it fails to load, such as one saved with
// another renderer (emulator 37.3, 2026-12-25), so a start never names the state of the other way.
export type Mode = 'window' | 'headless';
export const startMode = (headless: boolean, aqua: boolean): Mode => (headless || !aqua ? 'headless' : 'window');
export const stateName = (mode: Mode): string => `dibs_${mode}`;

// `<avd>.ini` names the AVD's folder, which need not be beside it.
export function hasState(avdHome: string, avd: string, mode: Mode): boolean {
  let ini = '';
  try {
    ini = readFileSync(join(avdHome, `${avd}.ini`), 'utf8');
  } catch {
    // no .ini: the folder beside it
  }
  const dir = /^path=(.+)$/m.exec(ini)?.[1]?.trim() || join(avdHome, `${avd}.avd`);
  return existsSync(join(dir, 'snapshots', stateName(mode), 'snapshot.pb'));
}

// `emulator`: the one to save, where `resource` is a class or `a|b`, which dibs save refuses.
export const noState = (resource: string, mode: Mode, emulator = resource) =>
  new MachineError(
    'boot-failed',
    `no saved state for ${resource} started ${mode === 'headless' ? 'without' : 'with'} a window: take ${emulator} with --boot${mode === 'headless' ? ' --headless' : ''} without --saved, set it up, then run dibs save ${emulator}`,
    { resource, state: stateName(mode) },
  );

// Whether the last start in an emulator's log loaded the state.
export function loadedState(logPath: string, mode: Mode): boolean {
  let log: string;
  try {
    log = readFileSync(logPath, 'utf8');
  } catch {
    return false;
  }
  return log.slice(log.lastIndexOf('Android emulator version') + 1).includes(`Successfully loaded snapshot '${stateName(mode)}'`);
}

// How dibs started the emulator of a boot record. `booted_at` ties it to that start: a later one, also by a version of
// dibs that does not write this, leaves it stale.
export const noteStart = (db: DatabaseSync, r: BootRow, mode: Mode, restore: boolean): void => {
  db.prepare('INSERT OR REPLACE INTO emulator_starts (key, booted_at, mode, restored) VALUES (?, ?, ?, ?)').run(r.key, r.booted_at, mode, restore ? RESTORING : PLAIN);
};
export const noteRestored = (db: DatabaseSync, r: BootRow): void => {
  db.prepare('UPDATE emulator_starts SET restored = ? WHERE key = ? AND booted_at = ? AND restored = ?').run(RESTORED, r.key, r.booted_at, RESTORING);
};
// emulator_starts.restored. Only a restore still going on can be joined: after it, someone may have used the emulator.
const PLAIN = 0;
export const RESTORING = 1;
const RESTORED = 2;
export const startOf = (db: DatabaseSync, r: BootRow) =>
  db.prepare('SELECT mode, restored FROM emulator_starts WHERE key = ? AND booted_at = ?').get(r.key, r.booted_at) as { mode: Mode; restored: number } | undefined;
export const restoresAs = (db: DatabaseSync, r: BootRow, mode: Mode): boolean => {
  const s = startOf(db, r);
  return s?.mode === mode && s.restored !== PLAIN;
};

const SAVE_LIMIT_MS = 120_000;

export function save(db: DatabaseSync, devices: Device[], owner: Owner, io: BootIo): { resource: string; state: string; serial: string } {
  const d = devices[0]!;
  const get = db.prepare('SELECT * FROM leases WHERE resource = ?');
  const lease = deviceKeys(d).map((k) => get.get(k) as Lease | undefined).find(Boolean);
  if (!lease) throw new MachineError('unknown-lease', `no lease on: ${d.id}`, { resources: [d.id] });
  if (lease.owner_type !== owner.type || lease.owner_id !== owner.id) throw new MachineError('not-owner', `not yours: ${lease.resource} (${lease.owner_type} ${lease.owner_id})`, [lease]);
  if (d.platform !== 'android' || d.type !== 'sim') throw new Error(`save is for Android emulators only: ${d.id} is not one`);
  const notBooted = (why: string) => new MachineError('not-booted', `cannot save ${d.id}: ${why}`, { resource: d.id });
  const row = bootRows(db).find((r) => r.key === d.avd && r.due === 0);
  const started = row && startOf(db, row);
  if (!row || !started) throw notBooted('dibs did not start the emulator it would save: give it back, then take it with --boot');
  const serial = row.serial!;
  const adb = (limitMs: number, ...args: string[]) => io.tool('adb', 'adb', ['-s', serial, ...args], [0], limitMs);
  let ready = false;
  try {
    ready = avdNameOf(io, serial, 5000) === d.avd && adb(5000, 'shell', 'getprop', 'sys.boot_completed').trim() === '1';
  } catch (e) {
    if (!(e instanceof MachineError)) throw e;
  }
  if (!ready) throw notBooted(`${serial} is not running it, or it has not finished booting`);
  const state = stateName(started.mode);
  const failed = (why: string) => new MachineError('save-failed', `${d.id} was not saved: ${why}`, { resource: d.id, state });
  let answer: string;
  try {
    answer = adb(SAVE_LIMIT_MS, 'emu', 'avd', 'snapshot', 'save', state).trim();
  } catch (e) {
    if (!(e instanceof MachineError)) throw e;
    throw failed(e.message);
  }
  // The console answers a refusal with "KO: <why>", and adb exits 0 all the same.
  if (answer.split('\n').pop()?.trim() !== 'OK') throw failed(answer || 'the emulator did not answer');
  return { resource: lease.resource, state, serial };
}
