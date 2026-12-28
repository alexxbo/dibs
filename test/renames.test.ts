// Intent: a take --wait, or a dibs run that waits, never leases a device that another owner took under a new name while it waited. Such a
// call goes on with the device list it read at its start, although inventory.yaml has been changed since. And dibs env names only devices
// that its owner holds, whatever name inventory.yaml has for them by now. Nor does a take or an adopt of a moved pin lease the device of another
// owner, whichever dibs took that lease. And an owner gets the device it holds, whatever id has moved to it, but not a running device that
// it does not hold and dibs did not boot. A class, a tag or a|b gives it that device before any other. A device that nobody holds is free for every owner, also while another one holds the device that had its
// id before.
// Intent: once an id was renamed, dibs devices and dibs doctor show the lease on its device, so that no agent is told to use a device that a
// take refuses.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BootIo } from '../src/boot.ts';
import { buildCatalog } from '../src/catalog.ts';
import { DEFAULT_LIMITS, validateInventory, type Device } from '../src/inventory.ts';
import { doctor } from '../src/doctor.ts';
import { envVars, ownerEnv } from '../src/env.ts';
import { claimForShutdown, reap } from '../src/lifecycle.ts';
import { processStart } from '../src/owner.ts';
import { MachineError, adopt, devices, give, list, take, takeWaiting, type Owner } from '../src/registry.ts';
import { save } from '../src/saved.ts';
import { cli, cliHome, code, expectExit, json, setup } from './helpers.ts';
import { PRO_MAX, SE } from './machine.ts';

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

// Source: AGENTS.md, behaviour is a contract. A take that answered with the lease under the old name would name a pin that is gone.
test('an owner that renamed the pin of a device it holds gets the device under the new name', () => {
  const { db, deps } = setup();
  take(db, pinned, a, ['ci_droid'], null, deps);
  assert.deepEqual(take(db, renamed, a, ['second'], null, deps).map((l) => l.resource), ['second']);
});

// Source: a run that adopted an emulator and renamed its pin was told that someone else may be using it (exit 6), and its class was busy.
const runs = (...avds: string[]) => ({ booted: () => new Set(avds) });
const notBootedByDibs: [string, (m: Machine, inv: typeof pinned) => void][] = [
  ['adopted', ({ db, deps }, inv) => void adopt(db, inv, a, 'ci_droid', { ...deps, ...runs('Pixel_10') })],
  ['took before it was started by hand', ({ db, deps }, inv) => void take(db, inv, a, ['ci_droid'], null, deps)],
];
for (const [how, hold] of notBootedByDibs) {
  for (const [what, before, after] of [['pin', pinned, renamed], ['listed id', listed('ci_droid'), listed('second')]] as const) {
    for (const wanted of ['second', 'android:phone', 'second|Medium_Tablet']) {
      test(`an owner gets the running device it ${how} as ${wanted} after its ${what} was renamed`, () => {
        const m = setup();
        hold(m, before);
        assert.deepEqual(take(m.db, after, a, [wanted], null, { ...m.deps, ...runs('Pixel_10') }).map((l) => l.resource), ['second']);
      });
    }
  }
}

// Source: README, a class gives your own lease first. Run a held the iPhone SE under the id that this one had before, and a class gave it the idle
// Pro Max as well, which dibs had booted. The Pro Max is no lease of run a either when the id has moved to it.
const iphones: Device[] = [
  { id: PRO_MAX, platform: 'ios', type: 'sim', udid: PRO_MAX, name: 'iPhone 15 Pro Max', class: 'ios:iphone', runtime: '27.3', state: 'booted' },
  { id: SE, platform: 'ios', type: 'sim', udid: SE, name: 'iPhone SE (3rd generation)', class: 'ios:iphone', runtime: '27.3', state: 'shutdown' },
];
const readIphones = (file: object) => {
  const inv = validateInventory({ ...file, tag: { [PRO_MAX]: ['ci'], [SE]: ['ci'] } });
  return { ...inv, devices: buildCatalog(inv, iphones) };
};
const listedIphones = (id: string) => readIphones({ devices: [{ id: 'max', platform: 'ios', type: 'sim', udid: PRO_MAX }, { id, platform: 'ios', type: 'sim', udid: SE }] });
const sePinned = readIphones({ pin: { ci_phone: SE } });
const seRenamed = readIphones({ pin: { second: SE } });
const withIdleProMax = (over: Parameters<typeof setup>[0] = {}) => {
  const m = setup({ booted: () => new Set([PRO_MAX]), ...over });
  m.db.prepare("INSERT INTO booted (key, resource, platform, booted_at, idle_since, due) VALUES (?, ?, 'ios', '2026-11-16T00:00:00Z', '2026-11-16T00:00:00Z', 0)").run(PRO_MAX, PRO_MAX);
  return m;
};
for (const [what, before, after] of [
  ['its pin was renamed', sePinned, seRenamed],
  ['its listed id was renamed', listedIphones('ci_phone'), listedIphones('second')],
  ['its pin moved to the idle one', sePinned, readIphones({ pin: { ci_phone: PRO_MAX, second: SE } })],
] as const) {
  for (const wanted of ['ios:iphone', 'tag:ci', `${PRO_MAX}|second`]) {
    test(`${wanted} gives an owner the simulator it holds and not an idle one before it, after ${what}`, () => {
      const { db, deps } = withIdleProMax();
      take(db, before, a, ['ci_phone'], null, deps);
      assert.deepEqual(take(db, after, a, [wanted], null, deps).map((l) => l.resource), ['second']);
    });
  }
}

test('a|b gives an owner the cabled phone it holds and not a free one before it, after its listed id was renamed', () => {
  const phones = (id: string) => read({ devices: [{ id: 'spare', platform: 'ios', type: 'physical', udid: '00008030-001A2B3C4D5E802E' }, { id, platform: 'ios', type: 'physical', udid: '00008101-000A1B2C3D4E001E' }] });
  const { db, deps } = setup();
  take(db, phones('phone'), a, ['phone'], null, deps);
  assert.deepEqual(take(db, phones('second'), a, ['spare|second'], null, deps).map((l) => l.resource), ['second']);
});

// Source: review of that order. A phone listed by its serial as the id has no serial of its own in the catalog once adb stops listing it, and its
// owner then got the spare one as well.
const SERIAL = '39081FDJH004NV';
const plugged: Device = { id: SERIAL, platform: 'android', type: 'physical', serial: SERIAL, name: 'Pixel 8', class: 'android:phone', state: 'booted' };
const bySerial = { id: SERIAL, platform: 'android', type: 'physical' };
const withPhone = (seen: Device[], phone: object, spare = 'spare', pin = {}) => {
  const inv = validateInventory({ devices: [{ id: spare, platform: 'android', type: 'physical', serial: '2B101FDH200ABC' }, phone], pin });
  return { ...inv, devices: buildCatalog(inv, seen) };
};
for (const [what, held] of [
  ['listed by its serial', bySerial],
  ['listed by its serial since its id was renamed', { ...bySerial, id: 'phone', serial: SERIAL }],
] as const) {
  test(`a|b gives an owner the phone it holds and not a free one before it, when that is ${what} and is unplugged`, () => {
    const { db, deps } = setup();
    take(db, withPhone([plugged], held), a, [held.id], null, deps);
    assert.deepEqual(take(db, withPhone([], bySerial), a, [`spare|${SERIAL}`], null, deps).map((l) => l.resource), [SERIAL]);
  });
}

// Source: follow-up to that review. Once the id of a phone was renamed to its serial, a take that knew no serial for it gave the phone of run a to
// run b. A take by id asks no adb for a devices: list, so the phone could be plugged in.
test('a phone whose id was renamed to its serial stays busy for others in a take that knows no serial for it', () => {
  const { db, deps } = setup();
  take(db, withPhone([], { ...bySerial, id: 'phone', serial: SERIAL }), a, ['phone'], null, deps);
  const after = withPhone([], bySerial);
  assert.equal(code(() => take(db, after, b, [SERIAL], null, deps)), 'busy');
  assert.deepEqual(take(db, after, b, [`${SERIAL}|spare`], null, deps).map((l) => l.resource), ['spare']);
});

// Source: README, an owner can still take the device it holds after an id of another owner moved to it, and is answered by the serial.
test('an owner gets the phone it holds, whose id was renamed to its serial, after a pin took over the id of another owner', () => {
  const { db, deps } = setup();
  const before = withPhone([], { ...bySerial, id: 'phone', serial: SERIAL });
  take(db, before, a, ['phone'], null, deps);
  take(db, before, c, ['spare'], null, deps);
  const after = withPhone([], bySerial, 'other', { spare: SERIAL });
  for (const o of [b, c]) assert.equal(code(() => take(db, after, o, [SERIAL], null, deps)), 'busy', o.id);
  assert.deepEqual(take(db, after, a, [SERIAL], null, deps).map((l) => `${l.resource} ${l.owner_id}`), [`${SERIAL} a`]);
});

// Source: the request for that order, a lease under which dibs is ending the device does not count. The reap below ends the iPhone SE after a boot
// and a shutdown that both failed.
test('a class does not give an owner the simulator it holds under its old id first while dibs shuts that one down', () => {
  const { db, deps } = withIdleProMax({ processStart });
  take(db, sePinned, a, ['ci_phone'], null, deps);
  db.prepare("INSERT INTO booted (key, resource, platform, booted_at, due) VALUES (?, 'ci_phone', 'ios', '2026-11-16T00:00:00Z', 1)").run(SE);
  let meanwhile: string[] = [];
  const io = { now: Date.now, tool: (_tool: string, _cmd: string, args: string[]) => {
    assert.deepEqual(args, ['simctl', 'shutdown', SE]);
    meanwhile = take(db, seRenamed, a, ['ios:iphone'], null, deps).map((l) => l.resource);
    return '';
  } } as Partial<BootIo> as BootIo;
  reap(db, DEFAULT_LIMITS, new Set([PRO_MAX, SE]), new Set(['ios']), io, deps.now(), deps);
  assert.deepEqual(meanwhile, [PRO_MAX]);
});

// Source: README, exit 6 is a device booted without a lease.
test('an owner that renamed a device it adopted is still refused a running device that it does not hold', () => {
  const m = setup(runs('Pixel_10', 'Medium_Tablet'));
  adopt(m.db, pinned, a, 'ci_droid', m.deps);
  assert.equal(code(() => take(m.db, renamed, a, ['Medium_Tablet'], null, m.deps)), 'booted-without-lease');
  give(m.db, a, ['ci_droid'], false);
  assert.equal(code(() => take(m.db, renamed, a, ['second'], null, m.deps)), 'booted-without-lease');
});

// Source: dibs env told a run the emulator of another run, because a pin had moved to it. `b` holds Medium_Tablet in every case.
const listedMoved = read({ devices: [{ id: 'second', platform: 'android', type: 'sim', avd: 'Pixel_10' }, { id: 'ci_droid', platform: 'android', type: 'sim', avd: 'Medium_Tablet' }] });
const twoPins = read({ pin: { ci_droid: 'Pixel_10', tablet: 'Medium_Tablet' } });
const swapped = read({ pin: { ci_droid: 'Medium_Tablet', tablet: 'Pixel_10' } });
const holds = (m: Machine, inv: typeof pinned, o: Owner) => ownerEnv(m.db, inv, o).devices.map((d) => [d.id, d.avd, d.booted_serial].filter(Boolean).join(' '));
// As dibs 0.3.0 left them: it recorded no device, and a take by class named the lease of a listed device by its pin.
const unrecorded = ({ db }: Machine) => void db.exec("DELETE FROM leased_devices WHERE resource = 'ci_droid'");
const allUnrecorded = ({ db }: Machine) => void db.exec('DELETE FROM leased_devices');
const byItsPin = ({ db }: Machine) => void db.exec("DELETE FROM leased_devices WHERE resource = 'phone'; DELETE FROM taken_in_runs WHERE resource = 'phone'; UPDATE leases SET resource = 'ci_droid' WHERE resource = 'phone'");
const listedPins = (phone: string, tab: string, pin: string) =>
  read({ devices: [{ id: 'phone', platform: 'android', type: 'sim', avd: phone }, { id: 'tab', platform: 'android', type: 'sim', avd: tab }], pin: { ci_droid: pin } });
const phonePinned = listedPins('Pixel_10', 'Medium_Tablet', 'phone');
const holdings: [string, typeof pinned, typeof pinned, (m: Machine) => void, string[], string[]][] = [
  ['a pin moved', pinned, moved, () => {}, ['second Pixel_10 emulator-5554'], ['ci_droid Medium_Tablet emulator-5556']],
  ['a listed id moved', listed('ci_droid'), listedMoved, () => {}, ['second Pixel_10 emulator-5554'], ['ci_droid Medium_Tablet emulator-5556']],
  ['two pins changed places', twoPins, swapped, () => {}, ['tablet Pixel_10 emulator-5554'], ['ci_droid Medium_Tablet emulator-5556']],
  ['a pin moved and its lease has no recorded device', pinned, moved, unrecorded, [], ['ci_droid Medium_Tablet emulator-5556']],
  ['a pin moved and neither lease has a recorded device', pinned, moved, allUnrecorded, [], ['ci_droid Medium_Tablet emulator-5556']],
  ['the pin of a listed device moved and neither lease has a recorded device', phonePinned, listedPins('Pixel_10', 'Medium_Tablet', 'tab'), (m) => (byItsPin(m), allUnrecorded(m)), [], ['tab Medium_Tablet emulator-5556']],
  // The id in the name of b's lease is on the device of a now, and the record of that lease says so.
  ['the listed ids below a pin changed places and only its lease has no recorded device', phonePinned, listedPins('Medium_Tablet', 'Pixel_10', 'tab'), byItsPin, ['tab Pixel_10 emulator-5554'], ['phone Medium_Tablet emulator-5556']],
  // The name is all that such a lease has, and it still tells the device.
  ['nothing moved and the lease has no recorded device', pinned, pinned, unrecorded, ['ci_droid Pixel_10 emulator-5554'], ['Medium_Tablet Medium_Tablet emulator-5556']],
];
for (const [what, before, after, meanwhile, ofA, ofB] of holdings) {
  test(`env names to each owner its own device: ${what}`, () => {
    const m = setup();
    take(m.db, before, a, ['ci_droid'], null, m.deps);
    const [lease] = take(m.db, before, b, ['Medium_Tablet'], null, m.deps);
    const boot = m.db.prepare("INSERT INTO booted (key, resource, platform, serial, port, booted_at, due) VALUES (?, ?, 'android', ?, ?, '2026-11-16T00:00:00Z', 0)");
    boot.run('Pixel_10', 'ci_droid', 'emulator-5554', 5554);
    boot.run('Medium_Tablet', lease!.resource, 'emulator-5556', 5556);
    meanwhile(m);
    assert.deepEqual([holds(m, after, a), holds(m, after, b)], [ofA, ofB]);
  });
}

// Source: README, a take of what you already hold succeeds. The same lease then stands for the old and the new device of the pin.
test('env names both devices of a moved pin that its owner took again, and only the first before that', () => {
  const m = setup();
  take(m.db, pinned, a, ['ci_droid'], null, m.deps);
  assert.deepEqual(holds(m, moved, a), ['second Pixel_10']);
  take(m.db, moved, a, ['ci_droid'], null, m.deps);
  assert.deepEqual(holds(m, moved, a).sort(), ['ci_droid Medium_Tablet', 'second Pixel_10']);
});

// Source: README, two held ids that would share a variable get none. One device named twice would lose its own variable that way.
test('env names a device once that its owner holds under its old and its new pin', () => {
  const m = setup();
  take(m.db, pinned, a, ['ci_droid'], null, m.deps);
  take(m.db, renamed, a, ['second'], null, m.deps);
  assert.deepEqual(holds(m, renamed, a), ['second Pixel_10']);
});

// Source: follow-up to the phone tests above. dibs env asks no adb for a devices: list, so it knows no serial for such a phone, and it told the
// scripts of the owner of no phone at all.
for (const [how, word, before] of [
  ['by a tag', 'tag:cabled', { ...bySerial, tags: ['cabled'] }],
  ['before its id was changed to the serial', 'phone', { ...bySerial, id: 'phone', serial: SERIAL }],
] as const) {
  test(`env names a phone listed by its serial that its owner took ${how}`, () => {
    const { db, deps } = setup();
    take(db, withPhone([plugged], before), a, [word], null, deps);
    const e = ownerEnv(db, withPhone([], bySerial), a);
    assert.deepEqual(e.devices, [{ id: SERIAL, platform: 'android', type: 'physical' }]);
    assert.deepEqual(envVars(e).filter(([k]) => k.startsWith('DIBS_DEVICE_')), [[`DIBS_DEVICE_${SERIAL}`, SERIAL]]);
  });
}

// Source: README, a device someone else booted is refused with exit 6, and a class skips it. Run a got it by the id that it held for another
// device: the id had moved in inventory.yaml. A listed id can be the AVD name of the device it moves to.
const named = read({ devices: [{ id: 'Medium_Tablet', platform: 'android', type: 'sim', avd: 'Pixel_10' }] });
for (const [what, id, before, after] of [
  ['pin', 'ci_droid', pinned, moved],
  ['listed id', 'ci_droid', listed('ci_droid'), listedMoved],
  ['listed id, the AVD name of another device,', 'Medium_Tablet', named, listed('second')],
] as const) {
  test(`an owner whose ${what} moved to a running device that it does not hold is refused that device`, () => {
    const m = setup(runs('Medium_Tablet'));
    take(m.db, before, a, [id], null, m.deps);
    // Twice: a refused take must not leave the device on record as one of its lease.
    for (const word of [id, id, 'Medium_Tablet']) {
      assert.throws(() => take(m.db, after, a, [word], null, m.deps), { code: 'booted-without-lease', detail: { resource: 'Medium_Tablet' } }, word);
    }
    assert.equal(code(() => take(m.db, after, a, ['android:tablet'], null, m.deps)), 'busy');
    assert.deepEqual(take(m.db, after, a, [`${id}|second`], null, m.deps).map((l) => l.resource), ['second']);
  });
}

// Source: README, a device you hold that already runs is left alone. A lease of dibs 0.3.0 has no recorded device, so its name tells what it holds.
for (const [what, hold] of [
  ['it adopted before its pin moved there', ({ db, deps }) => void adopt(db, pinned, a, 'Medium_Tablet', deps)],
  ['it adopted with dibs 0.3.0 before its pin moved there', ({ db, deps }) => {
    adopt(db, pinned, a, 'Medium_Tablet', deps);
    db.exec("DELETE FROM leased_devices WHERE resource = 'Medium_Tablet'");
  }],
  ['it adopted by its pin after that moved there', ({ db, deps }) => void adopt(db, moved, a, 'ci_droid', deps)],
] as [string, (m: Machine) => void][]) {
  test(`an owner gets the running device ${what}`, () => {
    const m = setup(runs('Medium_Tablet'));
    take(m.db, pinned, a, ['ci_droid'], null, m.deps);
    hold(m);
    for (const word of ['ci_droid', 'android:tablet']) assert.deepEqual(take(m.db, moved, a, [word], null, m.deps).map((l) => l.resource), ['ci_droid'], word);
  });
}
test('an owner gets the running device it adopted by its pin with dibs 0.3.0', () => {
  const m = setup(runs('Pixel_10'));
  adopt(m.db, pinned, a, 'ci_droid', m.deps);
  unrecorded(m);
  assert.deepEqual(take(m.db, pinned, a, ['ci_droid'], null, m.deps).map((l) => l.resource), ['ci_droid']);
});

const shown = ({ db, deps }: Machine, inv: typeof renamed) => Object.fromEntries(devices(db, inv, deps).map((d) => [d.avd, d.lease && `${d.lease.resource} ${d.lease.owner_id}`]));
for (const [what, before, after] of [
  ['pin', pinned, renamed],
  ['listed id', listed('ci_droid'), listed('second')],
] as const) {
  test(`dibs devices and dibs doctor find the lease of a device whose ${what} was renamed`, () => {
    const m = setup({ booted: () => new Set(['Pixel_10', 'Medium_Tablet']) });
    adopt(m.db, before, a, 'ci_droid', m.deps);
    assert.deepEqual(shown(m, after), { Pixel_10: 'ci_droid a', Medium_Tablet: null });
    assert.deepEqual(doctor(m.db, after, m.deps, false).findings.map((f) => [f.kind, f.resource]), [['booted-without-lease', 'Medium_Tablet']]);
  });
}

// Source: the goal of this change. doctor said nothing about a running device that nobody had leased once the id of another held device had moved
// to it. The finding names the device as the refused take does, and what it says about dibs adopt must hold. dibs booted
// the device of run a, whose boot record has the AVD name that is the id of the running one in one case.
const reports = (m: Machine, inv: typeof renamed) => doctor(m.db, inv, m.deps, false).findings;
const usual = 'Medium_Tablet is booted without a lease; dibs adopt Medium_Tablet leases it';
for (const [what, id, before, after, message] of [
  ['pin', 'ci_droid', pinned, moved, usual],
  ['listed id', 'ci_droid', listed('ci_droid'), listedMoved, usual],
  ['listed id, the AVD name of the held device,', 'Pixel_10', read({}), read({ devices: [{ id: 'Pixel_10', platform: 'android', type: 'sim', avd: 'Medium_Tablet' }] }), usual],
  ['listed id, the AVD name of the running device,', 'Medium_Tablet', named, listed('second'), `${usual} once run a has given back the lease of that name, which is for another device`],
] as const) {
  test(`dibs doctor reports a running device that nobody leased after another owner's ${what} moved to it`, () => {
    const m = setup();
    take(m.db, before, a, [id], null, m.deps);
    m.db.prepare("INSERT INTO booted (key, resource, platform, serial, port, booted_at, due) VALUES ('Pixel_10', ?, 'android', 'emulator-5554', 5554, '2026-11-16T00:00:00Z', 0)").run(id);
    Object.assign(m.deps, runs('Pixel_10', 'Medium_Tablet'));
    assert.deepEqual(reports(m, after), [{ kind: 'booted-without-lease', resource: 'Medium_Tablet', message }]);
    if (message !== usual) {
      assert.equal(code(() => adopt(m.db, after, c, 'Medium_Tablet', m.deps)), 'busy');
      give(m.db, a, [], false);
    }
    adopt(m.db, after, c, 'Medium_Tablet', m.deps);
    assert.deepEqual(reports(m, after), []);
  });
}

// Source: README, a lease of dibs 0.3.0 does not say which device it holds. After two ids changed places the phone of run b has no name of that
// lease any more, and a finding would tell others to adopt it.
test('dibs doctor does not report a running device whose id came from another lease while a lease without a record can be for it', () => {
  const m = setup(runs('Pixel_10'));
  take(m.db, listedTwo('Pixel_10', 'Medium_Tablet'), a, ['tablet'], null, m.deps);
  m.db.exec("INSERT INTO leases (resource, owner_type, owner_id, note, taken_at) VALUES ('ci_droid', 'run', 'b', NULL, '2026-11-16T00:00:00Z')");
  assert.deepEqual(reports(m, listedTwo('Medium_Tablet', 'Pixel_10')), []);
});

test('dibs devices shows who holds each device after a pin moved from one held device to another', () => {
  const m = setup();
  take(m.db, pinned, a, ['ci_droid'], null, m.deps);
  take(m.db, pinned, b, ['Medium_Tablet'], null, m.deps);
  assert.deepEqual(shown(m, moved), { Pixel_10: 'ci_droid a', Medium_Tablet: 'Medium_Tablet b' });
});

// Source: dibs devices named the run that held the moved id for a device that another run held under a lease of dibs 0.3.0, so an agent asked
// the wrong run to give it back.
for (const [what, before, after] of [
  ['pin', pinned, moved],
  ['listed id', listed('ci_droid'), listedMoved],
] as const) {
  test(`dibs devices shows who holds a device without a record after a ${what} moved to it`, () => {
    const m = setup();
    take(m.db, before, a, ['ci_droid'], null, m.deps);
    take(m.db, before, b, ['Medium_Tablet'], null, m.deps);
    allUnrecorded(m);
    assert.equal(shown(m, after).Medium_Tablet, 'Medium_Tablet b');
  });
}

// Source: AGENTS.md, the JSON is a contract. dibs devices has always answered with the lease under the id it prints.
test('dibs devices shows the lease under the new name when an owner holds a device under both names', () => {
  const m = setup();
  take(m.db, pinned, a, ['ci_droid'], null, m.deps);
  take(m.db, renamed, a, ['second'], null, m.deps);
  assert.equal(shown(m, renamed).Pixel_10, 'second a');
});
test('dibs devices shows the lease under the id when an owner holds a device without a record under its id and its AVD name', () => {
  const m = setup();
  take(m.db, pinned, a, ['ci_droid'], null, m.deps);
  take(m.db, read({}), a, ['Pixel_10'], null, m.deps);
  allUnrecorded(m);
  assert.equal(shown(m, pinned).Pixel_10, 'ci_droid a');
});

// Source: a take of a moved pin answered with the own lease of its caller while another run held the device under a lease of dibs 0.3.0.
for (const [what, call] of [
  ['a take of the pin', ({ db, deps }) => take(db, moved, a, ['ci_droid'], null, deps)],
  ['a take of its class', ({ db, deps }) => take(db, moved, a, ['android:tablet'], null, deps)],
  ['an adopt of the pin', ({ db, deps }) => adopt(db, moved, a, 'ci_droid', { ...deps, booted: () => new Set(['Medium_Tablet']) })],
] as [string, (m: Machine) => unknown][]) {
  test(`after a pin moved, ${what} is busy while another owner has a lease of the device without a record`, () => {
    const m = setup();
    take(m.db, pinned, a, ['ci_droid'], null, m.deps);
    take(m.db, pinned, b, ['Medium_Tablet'], null, m.deps);
    allUnrecorded(m);
    assert.equal(code(() => call(m)), 'busy');
  });
}

// Source: a take of the device that run b held was busy, because the id that run a held for another device had moved to it. The answer may not
// have the old id of the device as its name: after a swap that is the id of the device of run a. The device runs and dibs did not boot it.
const listedTwo = (droid: string, tablet: string) =>
  read({ devices: [{ id: 'ci_droid', platform: 'android', type: 'sim', avd: droid }, { id: 'tablet', platform: 'android', type: 'sim', avd: tablet }] });
for (const [what, before, held, after] of [
  ['a pin', pinned, 'Medium_Tablet', moved],
  ['a pin, in exchange for its own,', twoPins, 'tablet', swapped],
  ['a listed id, in exchange for its own,', listedTwo('Pixel_10', 'Medium_Tablet'), 'tablet', listedTwo('Medium_Tablet', 'Pixel_10')],
] as const) {
  for (const [how, call] of [
    ['a take of the id', ({ db, deps }) => take(db, after, b, ['ci_droid'], null, deps)],
    ['a take of its AVD name', ({ db, deps }) => take(db, after, b, ['Medium_Tablet'], null, deps)],
    ['a take of its class', ({ db, deps }) => take(db, after, b, ['android:tablet'], null, deps)],
    ['an adopt', ({ db, deps }) => [adopt(db, after, b, 'ci_droid', deps)]],
  ] as [string, (m: Machine) => { resource: string; owner_id: string }[]][]) {
    test(`after ${what} of another owner moved to a device, ${how} answers its holder`, () => {
      const m = setup({ booted: () => new Set(['Medium_Tablet']) });
      take(m.db, before, a, ['ci_droid'], null, m.deps);
      adopt(m.db, before, b, held, m.deps);
      assert.deepEqual(call(m).map((l) => `${l.resource} ${l.owner_id}`), ['Medium_Tablet b']);
      assert.deepEqual(shown(m, after), { Pixel_10: 'ci_droid a', Medium_Tablet: 'Medium_Tablet b' });
    });
  }
}

test('after a pin of another owner moved to a device, a take answers its holder also when no lease has a recorded device', () => {
  const m = setup();
  take(m.db, pinned, a, ['ci_droid'], null, m.deps);
  take(m.db, pinned, b, ['Medium_Tablet'], null, m.deps);
  allUnrecorded(m);
  assert.deepEqual(take(m.db, moved, b, ['ci_droid'], null, m.deps).map((l) => l.resource), ['Medium_Tablet']);
});

// Source: a device that nobody held was busy for everyone but run a, because the id that run a held for another device had moved to it. Its new
// holder cannot have that id as the name of its lease, which is still the one of run a.
for (const [what, before, after] of [
  ['a pin', pinned, moved],
  ['a listed id', listed('ci_droid'), listedMoved],
] as const) {
  for (const [how, call, running] of [
    ['a take of the id', ({ db, deps }) => take(db, after, c, ['ci_droid'], null, deps), []],
    ['a take of its AVD name', ({ db, deps }) => take(db, after, c, ['Medium_Tablet'], null, deps), []],
    ['a take of its class', ({ db, deps }) => take(db, after, c, ['android:tablet'], null, deps), []],
    ['an adopt', ({ db, deps }) => [adopt(db, after, c, 'ci_droid', deps)], ['Medium_Tablet']],
  ] as [string, (m: Machine) => { resource: string; owner_id: string }[], string[]][]) {
    test(`after ${what} of another owner moved to a free device, ${how} leases it and leaves the lease of that owner on its device`, () => {
      const m = setup(runs(...running));
      take(m.db, before, a, ['ci_droid'], null, m.deps);
      assert.deepEqual(call(m).map((l) => `${l.resource} ${l.owner_id}`), ['Medium_Tablet c']);
      assert.deepEqual(shown(m, after), { Pixel_10: 'ci_droid a', Medium_Tablet: 'Medium_Tablet c' });
    });
  }
}

// The word the run was called with is the name of the lease of run a, and its own lease has another name.
test('a dibs run --take of a free device that has the id of another lease ends with only that lease left', async () => {
  const phones = (first: string, second: string) => `devices:
  - {id: ${first}, platform: ios, type: physical, udid: 00008030-001A2B3C4D5E802E}
  - {id: ${second}, platform: ios, type: physical, udid: 00008101-000A1B2C3D4E001E}
`;
  const home = cliHome(phones('phone', 'spare'));
  expectExit(await cli(home, ['take', 'phone', '--run', 'a']), 0);
  writeFileSync(join(home, 'inventory.yaml'), phones('old-phone', 'phone'));
  const r = await cli(home, ['run', '--take', 'phone', '--run', 'c', '--', '/bin/sh', '-c', 'echo $DIBS_DEVICE_PHONE']);
  expectExit(r, 0);
  assert.equal(r.stdout.trim(), '00008101-000A1B2C3D4E001E');
  const { leases } = json(await cli(home, ['list']));
  assert.deepEqual(leases.map((l: { resource: string; owner_id: string }) => `${l.resource} ${l.owner_id}`), ['phone a']);
});

// Source: README, a lease of dibs 0.3.0 has a recorded device only if dibs booted it. If not, only its name tells what it holds. In the last case
// the id of the tablet names a lease with a record, and its pin the older lease.
const pinnedAnew = read({ devices: [{ id: 'older', platform: 'android', type: 'sim', avd: 'Pixel_10' }, { id: 'phone', platform: 'android', type: 'sim', avd: 'Medium_Tablet' }], pin: { ci_droid: 'phone' } });
for (const [what, after, before] of [
  ['its pin names a lease without a record', moved, () => {}],
  ['its listed id names a lease without a record', listedMoved, () => {}],
  ['its pin names a lease without a record and its listed id one of another device', pinnedAnew, ({ db, deps }) => void take(db, phonePinned, a, ['phone'], null, deps)],
] as [string, typeof pinned, (m: Machine) => void][]) {
  test(`a device stays busy while ${what}`, () => {
    const m = setup();
    before(m);
    m.db.exec("INSERT INTO leases (resource, owner_type, owner_id, note, taken_at) VALUES ('ci_droid', 'run', 'b', NULL, '2026-11-16T00:00:00Z')");
    for (const word of ['ci_droid', 'Medium_Tablet', 'android:tablet']) assert.equal(code(() => take(m.db, after, c, [word], null, m.deps)), 'busy', word);
    assert.equal(code(() => adopt(m.db, after, c, 'ci_droid', { ...m.deps, ...runs('Medium_Tablet') })), 'busy');
    assert.equal(shown(m, after).Medium_Tablet, 'ci_droid b');
  });
}

// Source: the live proof of this change; run c got a phone that run b held by a lease of dibs 0.3.0. After two ids changed places the phone has no
// name of that lease any more, only the id that names the lease of run a for the tablet. Its holder can still take it.
test('a device whose id came from another lease stays busy for others while a lease without a record can be for it', () => {
  const m = setup();
  take(m.db, listedTwo('Pixel_10', 'Medium_Tablet'), a, ['tablet'], null, m.deps);
  m.db.exec("INSERT INTO leases (resource, owner_type, owner_id, note, taken_at) VALUES ('ci_droid', 'run', 'b', NULL, '2026-11-16T00:00:00Z')");
  const after = listedTwo('Medium_Tablet', 'Pixel_10');
  for (const word of ['tablet', 'Pixel_10', 'android:phone']) assert.equal(code(() => take(m.db, after, c, [word], null, m.deps)), 'busy', word);
  assert.equal(code(() => adopt(m.db, after, c, 'tablet', { ...m.deps, ...runs('Pixel_10') })), 'busy');
  assert.equal(shown(m, after).Pixel_10, 'tablet a');
  assert.deepEqual(take(m.db, after, b, ['tablet'], null, m.deps).map((l) => `${l.resource} ${l.owner_id}`), ['Pixel_10 b']);
});

// Source: a listed Android phone without a serial has no recorded device either. The take adds its lease before the one of the tablet.
test('one take gets a listed phone without a serial and a free device that has the id of another lease', () => {
  const m = setup();
  take(m.db, pinned, a, ['ci_droid'], null, m.deps);
  const after = read({ devices: [{ id: 'cabled', platform: 'android', type: 'physical' }, { id: 'ci_droid', platform: 'android', type: 'sim', avd: 'Medium_Tablet' }] });
  assert.deepEqual(take(m.db, after, c, ['cabled', 'ci_droid'], null, m.deps).map((l) => `${l.resource} ${l.owner_id}`), ['cabled c', 'Medium_Tablet c']);
  assert.deepEqual(list(m.db, m.deps).map((l) => `${l.resource} ${l.owner_id}`), ['Medium_Tablet c', 'cabled c', 'ci_droid a']);
});

// Source: README, dibs devices prints the lease of a device or null, and save is for a device you hold.
test('dibs devices shows a device as free after the id of a lease moved to it, and the owner of that lease cannot save it', () => {
  const m = setup();
  take(m.db, pinned, a, ['ci_droid'], null, m.deps);
  assert.deepEqual(shown(m, moved), { Pixel_10: 'ci_droid a', Medium_Tablet: null });
  const tablet = moved.devices.filter((d) => d.avd === 'Medium_Tablet');
  assert.equal(code(() => save(m.db, tablet, a, {} as BootIo)), 'unknown-lease');
});

// Source: review of this change. A listed id can be the AVD name of another device. While run a waited for the boot of a phone with such an id,
// run c could lease and boot the tablet with that AVD name, and the boot of run a, once it failed, shut it down. Without an id of its own the
// tablet has no name left for a second lease either.
for (const [what, after] of [
  ['with an id of its own', read({ devices: [{ id: 'tablet', platform: 'android', type: 'sim', avd: 'Medium_Tablet' }] })],
  ['without another name', read({})],
] as const) {
  test(`a free device ${what} is busy, and dibs devices says so, while its AVD name is the name of a lease of another device`, () => {
    const m = setup();
    take(m.db, read({ devices: [{ id: 'Medium_Tablet', platform: 'android', type: 'sim', avd: 'Pixel_10' }] }), a, ['Medium_Tablet'], null, m.deps);
    const { id } = after.devices.find((d) => d.avd === 'Medium_Tablet')!;
    assert.equal(code(() => take(m.db, after, c, [id], null, m.deps)), 'busy');
    assert.equal(shown(m, after).Medium_Tablet, 'Medium_Tablet a');
  });
}
