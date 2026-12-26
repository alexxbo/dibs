// Intent: a take --wait, or a dibs run that waits, never leases a device that another owner took under a new name while it waited. Such a
// call goes on with the device list it read at its start, although inventory.yaml has been changed since.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCatalog } from '../src/catalog.ts';
import { validateInventory, type Device } from '../src/inventory.ts';
import { claimForShutdown } from '../src/lifecycle.ts';
import { processStart } from '../src/owner.ts';
import { MachineError, adopt, give, list, take, takeWaiting, type Owner } from '../src/registry.ts';
import { code, setup } from './helpers.ts';

const a: Owner = { type: 'run', id: 'a' };
const b: Owner = { type: 'run', id: 'b' };
const c: Owner = { type: 'run', id: 'c' };
// As discovery finds them on the machine of test/fixtures/avd.
const found: Device[] = [
  { id: 'Pixel_10', platform: 'android', type: 'sim', avd: 'Pixel_10', name: 'Pixel_10', class: 'android:phone', runtime: '36', state: 'shutdown' },
  { id: 'Medium_Tablet', platform: 'android', type: 'sim', avd: 'Medium_Tablet', name: 'Medium_Tablet', class: 'android:tablet', runtime: '36', state: 'shutdown' },
];
const read = (file: object) => {
  const inv = validateInventory(file);
  return { ...inv, devices: buildCatalog(inv, found) };
};
const pinned = read({ pin: { ci_droid: 'Pixel_10' } });
const renamed = read({ pin: { second: 'Pixel_10' } });
const moved = read({ pin: { second: 'Pixel_10', ci_droid: 'Medium_Tablet' } });
const listed = (id: string) => read({ devices: [{ id, platform: 'android', type: 'sim', avd: 'Pixel_10' }, { id: 'Medium_Tablet', platform: 'android', type: 'sim', avd: 'Medium_Tablet' }] });

type Machine = ReturnType<typeof setup>;
const taken = (inv: typeof renamed) => ({ db, deps }: Machine) => void take(db, inv, a, ['second'], null, deps);
const cases: [string, typeof pinned, string, (m: Machine) => void][] = [
  ['a renamed pin', pinned, 'ci_droid', taken(renamed)],
  ['a renamed listed id', listed('ci_droid'), 'ci_droid', taken(listed('second'))],
  ['a renamed pin of the class it waits for', pinned, 'android:phone', taken(renamed)],
  // The emulator runs only for the adopt: its lease has to stand while its holder restarts it.
  ['a renamed pin that the other owner adopted', pinned, 'ci_droid', ({ db, deps }) => void adopt(db, renamed, a, 'second', { ...deps, booted: () => new Set(['Pixel_10']) })],
  ['a renamed pin that dibs is shutting down after a give', pinned, 'ci_droid', ({ db }) =>
    claimForShutdown(db, { key: 'Pixel_10', resource: 'second', platform: 'android', serial: 'emulator-5554', port: 5554, booted_at: '2026-11-16T00:00:00Z', idle_since: null, due: 0 }, '2026-11-16T00:00:00Z')],
];
for (const [what, before, wanted, meanwhile] of cases) {
  test(`a waiting take does not lease ${what}`, async () => {
    const m = setup({ processStart }); // the shutdown is leased to this process
    const { db, deps } = m;
    take(db, before, a, ['ci_droid'], null, deps);
    take(db, before, c, ['Medium_Tablet'], null, deps); // keeps the waiting call off the device between the give and the new lease
    let clock = 0;
    const waited = takeWaiting(() => take(db, before, b, [wanted, 'Medium_Tablet'], null, deps), 2, async (ms) => {
      if (clock === 0) {
        give(db, a, [], false);
        meanwhile(m);
        give(db, c, [], false);
      }
      clock += ms;
    }, () => clock);
    await assert.rejects(waited, (e: MachineError) => e.code === 'busy');
    assert.deepEqual(list(db, deps).map((l) => l.resource), ['second']);
  });
}

// The waiting owner holds a lease of its own under the name it waits for: the pin moved to another device, which it took in another shell.
test('a waiting take does not answer with its own lease of the device the pin moved to', () => {
  const { db, deps } = setup();
  take(db, moved, a, ['second'], null, deps);
  take(db, moved, b, ['ci_droid'], null, deps);
  assert.equal(code(() => take(db, pinned, b, ['ci_droid'], null, deps)), 'busy');
});

// The owner of a moved pin takes it again and is answered with the lease it has: that lease now stands for both devices.
for (const [how, again] of [
  ['takes', ({ db, deps }) => take(db, moved, a, ['ci_droid'], null, deps)[0]!],
  ['adopts', ({ db, deps }) => adopt(db, moved, a, 'ci_droid', { ...deps, booted: () => new Set(['Medium_Tablet']) })],
] as [string, (m: Machine) => { resource: string }][]) {
  test(`a waiting take leases neither device of a moved pin that its owner ${how} again`, () => {
    const m = setup();
    const { db, deps } = m;
    take(db, pinned, a, ['ci_droid'], null, deps);
    assert.equal(again(m).resource, 'ci_droid');
    assert.equal(code(() => take(db, pinned, b, ['Medium_Tablet'], null, deps)), 'busy');
    assert.equal(code(() => take(db, moved, b, ['second'], null, deps)), 'busy');
  });
}

test('a device that a waiting take got by its own lease of a moved pin is busy for others', () => {
  const { db, deps } = setup();
  take(db, moved, b, ['ci_droid'], null, deps);
  assert.deepEqual(take(db, pinned, b, ['ci_droid'], null, deps).map((l) => l.resource), ['ci_droid']);
  assert.equal(code(() => take(db, moved, a, ['second'], null, deps)), 'busy');
});

// The same two owners the other way round: the waiting call gets the device after the rename, under the name it asked for.
test('a device that a waiting take leased under its old name is busy under the new one', () => {
  const { db, deps } = setup();
  take(db, pinned, b, ['ci_droid'], null, deps);
  assert.equal(code(() => take(db, renamed, a, ['second'], null, deps)), 'busy');
  assert.equal(code(() => adopt(db, renamed, a, 'second', { ...deps, booted: () => new Set(['Pixel_10']) })), 'busy');
});

// Source: AGENTS.md, behaviour is a contract. dibs env finds a lease by the names in inventory.yaml, so the old lease would show no device.
test('an owner that renamed the pin of a device it holds gets the device under the new name', () => {
  const { db, deps } = setup();
  take(db, pinned, a, ['ci_droid'], null, deps);
  assert.deepEqual(take(db, renamed, a, ['second'], null, deps).map((l) => l.resource), ['second']);
});
