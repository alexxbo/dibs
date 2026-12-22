// Intent: a class selector picks, in this order, the owner's own lease, a free
// device dibs booted, then a shut-down device; a device booted by someone else is never picked.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateInventory, type Device } from '../src/inventory.ts';
import { list, take, type Deps, type Owner } from '../src/registry.ts';
import { alive, code, setup } from './helpers.ts';

const a: Owner = { type: 'run', id: 'a' };
const b: Owner = { type: 'run', id: 'b' };
const phone = (udid: string, runtime: string): Device => ({ id: udid, platform: 'ios', type: 'sim', udid, class: 'ios:iphone', runtime, name: udid });
// Newest runtime first, the order discovery gives.
const catalog = validateInventory({});
catalog.devices = [phone('NEW-1', '27.3'), phone('NEW-2', '27.3'), phone('OLD-1', '26.4')];

const resources = (db: Parameters<typeof take>[0], o: Owner, w: string[], deps: Deps) =>
  take(db, catalog, o, w, null, deps).map((l) => l.resource);

test('class pick: the newest runtime first among shut-down devices', () => {
  const { db, deps } = setup();
  assert.deepEqual(resources(db, a, ['ios:iphone'], deps), ['NEW-1']);
  assert.deepEqual(resources(db, b, ['ios:iphone'], deps), ['NEW-2']);
});

test('class pick: the owner\'s own lease comes before a free device', () => {
  const { db, deps } = setup();
  resources(db, a, ['OLD-1'], deps);
  assert.deepEqual(resources(db, a, ['ios:iphone'], deps), ['OLD-1']);
});

test('class pick: a free device dibs booted comes before a shut-down one', () => {
  const { db, deps } = setup({ booted: () => new Set(['OLD-1']), toolBooted: () => new Set(['OLD-1']) });
  assert.deepEqual(resources(db, a, ['ios:iphone'], deps), ['OLD-1']);
});

test('class pick: a device booted by someone else is skipped, and busy when nothing else is free', () => {
  const { db, deps } = setup({ booted: () => new Set(['NEW-1', 'NEW-2']) });
  assert.deepEqual(resources(db, a, ['ios:iphone'], deps), ['OLD-1']);
  assert.equal(code(() => take(db, catalog, b, ['ios:iphone'], null, deps)), 'busy');
});

test('class pick: the runtime major narrows the choice', () => {
  const { db, deps } = setup();
  assert.deepEqual(resources(db, a, ['ios:iphone@26'], deps), ['OLD-1']);
  assert.equal(code(() => take(db, catalog, b, ['ios:iphone@26'], null, deps)), 'busy');
  assert.equal(code(() => take(db, catalog, b, ['ios:iphone@25'], null, deps)), 'unknown-resource');
});

test('a class take with a port is all or none: no free port leaves no device lease', () => {
  const { db, deps } = setup();
  const oneport = { ...catalog, ports: { from: 19000, to: 19000 } };
  take(db, oneport, a, ['port'], null, deps);
  assert.equal(code(() => take(db, oneport, b, ['ios:iphone@27', 'port'], null, deps)), 'no-free-port');
  assert.deepEqual(list(db, alive).map((l) => l.resource), ['port:19000']);
});

test('class pick: two class selectors in one take get two different devices', () => {
  const { db, deps } = setup();
  assert.deepEqual(resources(db, a, ['ios:iphone', 'ios:iphone@27'], deps), ['NEW-1', 'NEW-2']);
});
