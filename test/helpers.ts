import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateInventory } from '../src/inventory.ts';
import { MachineError, openRegistry, type Deps } from '../src/registry.ts';

export const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
export const SLOW_TOOLS = new URL('./fixtures/slow-tools.ts', import.meta.url).href;

export const inv = validateInventory({
  ports: { from: 19000, to: 19002 },
  disk: { dispatch_min_gb: 40, run_min_gb: 15 },
  devices: [
    { id: 'iphone-16', platform: 'ios', type: 'sim', udid: 'B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3' },
    { id: 'pixel-emu', platform: 'android', type: 'sim', avd: 'pixel_avd' },
    { id: 'pixel-emu-2', platform: 'android', type: 'sim', avd: 'pixel_avd_2' },
    { id: 'iphone-real', platform: 'ios', type: 'physical', udid: '00008101-000A1B2C3D4E001E' },
  ],
});

// Sweeping deps that never find an owner dead, for tests that only list.
export const alive = { pathExists: () => true, processStart: () => 'Mon Jan 1 00:00:00 2026', listening: () => new Set<number>() };

// The suite can be the command of a `dibs run`, and nearly every test passes its environment on to dibs: without this, dibs answers for what
// that run holds too. Here and not in `cli`, because tests also start dibs themselves. No run sets DIBS_HOME, and without it a test that
// forgot its scratch home would reach ~/.machine.
for (const name of Object.keys(process.env)) if (name.startsWith('DIBS_') && name !== 'DIBS_HOME') delete process.env[name];

// Every path of the tests goes through a scratch folder: never the real ~/.machine. The folders of one test process sit under one
// root that the process removes when it ends, so a run leaves nothing in the temp folder.
const SCRATCH_ROOT = mkdtempSync(join(tmpdir(), 'dibs-tests '));
process.on('exit', () => rmSync(SCRATCH_ROOT, { recursive: true, force: true }));
export const scratch = (name = 'dibs ') => mkdtempSync(join(SCRATCH_ROOT, name));

// An owner that dies on demand: dibs takes only for a --checkout that exists, and removing the folder leaves the lease without one.
export function doomedWorktree(home: string) {
  const path = join(home, 'gone worktree');
  mkdirSync(path);
  return { path, remove: () => rmSync(path, { recursive: true }) };
}

export function setup(over: Partial<Deps> = {}) {
  const home = scratch();
  const deps: Deps = { booted: () => new Set(), ...alive, now: () => '2026-11-16T00:00:00Z', ...over };
  return { home, db: openRegistry(home), deps };
}

export const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof MachineError) return e.code;
    throw e;
  }
  return 'ok';
};

export const INVENTORY_YAML = `ports: {from: 19000, to: 19999}
disk: {dispatch_min_gb: 40, run_min_gb: 15}
devices:
  - {id: phone, platform: ios, type: physical, udid: 00008030-001A2B3C4D5E802E}
  - {id: sim, platform: ios, type: sim, udid: 5C1F0A7E-9B2D-4E61-8A34-2D7B90C1E4F5}
  - {id: emu, platform: android, type: sim, avd: avd_one}
`;

export function cliHome(yaml = INVENTORY_YAML) {
  const home = scratch();
  writeFileSync(join(home, 'inventory.yaml'), yaml);
  return home;
}

// What lsof 4.91 answers to the question of dibs when no port listens (recorded on macOS 27.3): exit 1, and the two lines only with -V.
const NOTHING_LISTENS = ['lsof: Internet address not located: TCP', 'lsof: TCP state not located: LISTEN'];
export const LSOF_NONE = `case " $* " in *" -V "*) printf '%s\\n' ${NOTHING_LISTENS.map((l) => `'${l}'`).join(' ')} ;; esac\nexit 1\n`;

// Outside a sandbox, also when the suite runs in one: sandbox-exec starts the command after the profile.
const NO_SANDBOX = 'shift 2\nexec "$@"\n';

export type Run = { code: number; stdout: string; stderr: string };
type CliOptions = { env?: Record<string, string>; cwd?: string; detached?: boolean; spawned?: (p: ChildProcess) => void; preload?: string };

const running = new Set<Promise<Run>>(); // dibs calls that have not ended
const STAND_INS = stubTools({}).env;

// `detached` gives dibs a process group of its own, `spawned` gets the process, for a test that signals either. `preload` is a module that
// the process loads before dibs. dibs finds the stand-ins of stubTools, with nothing booted and no port in use, unless `env` has a PATH.
export function cli(home: string, args: string[], opts: CliOptions = {}): Promise<Run> {
  const call = new Promise<Run>((resolve) => {
    // No Android SDK, AVD folder or installed skill of the real machine: dibs reads only this scratch home.
    const base = { ...process.env, ...STAND_INS, HOME: join(home, 'user'), DIBS_HOME: home, MACHINE_HOME: home, MACHINE_POOLS_HELD: '', ANDROID_HOME: join(home, 'no-sdk'), ANDROID_SDK_ROOT: join(home, 'no-sdk'), ANDROID_AVD_HOME: join(home, 'avd') };
    const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', SLOW_TOOLS, ...(opts.preload ? ['--import', opts.preload] : []), cliPath, ...args], {
      env: { ...base, ...opts.env },
      cwd: opts.cwd ?? tmpdir(),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: opts.detached,
    });
    opts.spawned?.(p);
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    p.on('exit', (c) => resolve({ code: c ?? -1, stdout, stderr }));
  });
  running.add(call);
  void call.then(() => running.delete(call));
  return call;
}

// A dibs call of which a test can tell that it waits. Neither a call that waits for the write lock of the registry nor one that was
// refused and will try again starts a tool or writes a row a test could wait for.
export function watched(home: string, args: string[], opts: CliOptions = {}) {
  const log = join(scratch(), 'transactions.log');
  const logged = (statement: string) => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((l) => l === statement).length : 0);
  return {
    ended: cli(home, args, { ...opts, env: { ...opts.env, DIBS_TEST_TRANSACTIONS: log }, preload: new URL('./fixtures/log-transactions.ts', import.meta.url).href }),
    began: () => logged('BEGIN IMMEDIATE'), // how often it has asked for the write lock
    refused: () => logged('ROLLBACK'),
  };
}

// A dibs call whose time limits a test can stop, once. dibs gives an old emulator 60 s to end, whatever the boot limit, and the next dibs of a
// test can start later than that. Stop the clock only when the call has got where the test wants it: a call that never gets there must still
// end by its limits, or `until` waits for good.
export function clocked(home: string, args: string[], opts: CliOptions = {}) {
  const stopped = join(scratch(), 'clock-stopped');
  return {
    ended: cli(home, args, { ...opts, env: { ...opts.env, DIBS_TEST_CLOCK_STOPPED: stopped }, preload: new URL('./fixtures/stopped-clock.ts', import.meta.url).href }),
    stopClock: () => writeFileSync(stopped, ''),
    startClock: () => rmSync(stopped, { force: true }),
  };
}

// Opens the registry of `home` in six processes at the same moment and returns their exit codes. None opens it before all six have loaded
// dibs, so their opens overlap however long a process takes to start. One whose test process is gone ends.
export async function openAtOnce(home: string): Promise<(number | null)[]> {
  const go = join(scratch(), 'go');
  const child = `const [go, home, registry] = process.argv.slice(1);
    const { existsSync, writeSync } = await import('node:fs');
    const { openRegistry } = await import(registry);
    writeSync(1, 'ready');
    while (!existsSync(go)) if (process.ppid === 1) process.exit(1);
    openRegistry(home).close();`;
  const args = ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', child, go, home, new URL('../src/registry.ts', import.meta.url).href];
  const opens = Array.from({ length: 6 }, () => spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'] }));
  const exits = opens.map((p) => once(p, 'exit').then(([exit]) => exit));
  try {
    await Promise.all(opens.map((p, i) => Promise.race([once(p.stdout, 'data'), exits[i]!.then((exit) => assert.fail(`exit ${exit} before it opened the registry`))])));
  } finally {
    writeFileSync(go, '');
  }
  return Promise.all(exits);
}

export const json = (r: Run) => JSON.parse(r.stdout);
export const errorJson = (r: Run) => JSON.parse(r.stderr.trim().split('\n').pop()!);

// A folder of stand-in `xcrun` and `adb` scripts, so no test reaches a real simulator or emulator. PATH holds only this
// folder plus the system tools (ps, git, lsof, sh).
export function stubTools(o: { iosBooted?: string[]; androidBooted?: Record<string, string>; adb?: boolean; xcrun?: boolean }) {
  const bin = scratch('dibs bin ');
  if (o.xcrun !== false) {
    const devices = (o.iosBooted ?? []).map((u) => ({ udid: u, state: 'Booted' }));
    writeFileSync(join(bin, 'xcrun'), `#!/bin/sh\ncat <<'EOF'\n${JSON.stringify({ devices: { 'iOS 18': devices } })}\nEOF\n`);
    chmodSync(join(bin, 'xcrun'), 0o755);
  }
  if (o.adb !== false) {
    const emus = o.androidBooted ?? {};
    const lines = Object.keys(emus).map((s) => `${s}\tdevice`).join('\n');
    const cases = Object.entries(emus).map(([s, avd]) => `  *"${s}"*) echo ${avd} ;;`).join('\n');
    writeFileSync(
      join(bin, 'adb'),
      `#!/bin/sh\nif [ "$1" = devices ]; then printf 'List of devices attached\\n${lines}\\n'; exit 0; fi\ncase "$*" in\n${cases}\nesac\n`,
    );
    chmodSync(join(bin, 'adb'), 0o755);
  }
  // No listening port on the stand-in machine: a real listener on 19000 must not change a test's answer.
  writeFileSync(join(bin, 'lsof'), `#!/bin/sh\n${LSOF_NONE}`);
  chmodSync(join(bin, 'lsof'), 0o755);
  writeFileSync(join(bin, 'sandbox-exec'), `#!/bin/sh\n${NO_SANDBOX}`);
  chmodSync(join(bin, 'sandbox-exec'), 0o755);
  return { bin, env: { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin` } };
}

export const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// The condition of a loop in a shell script that a test starts: such a script outlives a test process that is killed.
export const TEST_RUNS = `kill -0 ${process.pid} 2>/dev/null`;

// The wait of such a script until the test writes `file`. A run that is interrupted or fails first never writes it, and without the second
// condition the script then waits for ever.
export const untilWritten = (file: string) => `while [ ! -e "${file}" ] && ${TEST_RUNS}; do sleep 0.05; done`;

// Gives up after 10 s in which no dibs call ran, never while one still runs: a slow machine needed 20 s to bring two overlapping calls
// where a test wanted them. The limits of dibs itself end a call that never gets there.
export const until = async (what: string, done: () => boolean) => {
  const answers: string[] = [];
  for (const call of running) void call.then((r) => answers.push(`exit ${r.code} ${r.stderr.trim()}`));
  for (let left = 200; left > 0; left -= running.size ? 0 : 1) {
    if (done()) return;
    await new Promise((res) => setTimeout(res, 50));
  }
  assert.fail(`never happened: ${what}; dibs calls that ended meanwhile: ${answers.join(', ') || 'none'}`);
};

// Until two calls of one owner boot a device: `ids` is its id, or both ids when it was renamed in between. dibs notes a call in the transaction
// in which it joins the boot of another one. The tools it starts before that, such as discovery, do not show that it has joined.
export const bothWaitFor = async (m: { home: string }, ...ids: string[]) => {
  const db = openRegistry(m.home);
  try {
    const calls = db.prepare(`SELECT count(*) AS n FROM open_calls WHERE resource IN (${ids.map(() => '?')})`);
    await until(`two calls boot ${ids}`, () => (calls.get(...ids) as { n: number }).n === 2);
  } finally {
    db.close();
  }
};

export function expectExit(r: Run, want: number) {
  assert.equal(r.code, want, `exit ${r.code}, stdout: ${r.stdout}, stderr: ${r.stderr}`);
}

// Stand-in tools for discovery: `xcrun` answers `simctl list -j` and `xctrace` with recorded output and logs every call
// to calls.log, `plutil` prints the capabilities of the device type named by the bundle path, and `emulator` and `adb`
// answer the recorded AVD list. The log lets a test prove that nothing created, booted or erased a device.
export function stubDiscovery(o: { simctl: unknown; capabilities: Record<string, unknown>; xctrace: string; avds: string[]; adb?: string }) {
  const bin = scratch('dibs bin ');
  const sh = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}`);
    chmodSync(join(bin, name), 0o755);
  };
  const dir = join(bin, 'data');
  mkdirSync(dir);
  writeFileSync(join(dir, 'simctl.json'), JSON.stringify(o.simctl));
  const all = (o.simctl as { devices: Record<string, { state: string }[]> }).devices;
  const booted = Object.fromEntries(Object.entries(all).map(([rt, ds]) => [rt, ds.filter((d) => d.state !== 'Shutdown')]));
  writeFileSync(join(dir, 'booted.json'), JSON.stringify({ devices: booted }));
  writeFileSync(join(dir, 'xctrace.txt'), o.xctrace);
  writeFileSync(join(dir, 'avds.txt'), o.avds.join('\n') + '\n');
  writeFileSync(join(dir, 'adb.txt'), o.adb ?? 'List of devices attached\n');
  for (const [name, caps] of Object.entries(o.capabilities)) writeFileSync(join(dir, `caps-${name}.json`), JSON.stringify(caps));
  const log = join(bin, 'calls.log');
  sh('xcrun', `echo "xcrun $*" >> "${log}"\ncase "$*" in\n  "simctl list -j") cat "${dir}/simctl.json" ;;\n  "simctl list devices -j") cat "${dir}/booted.json" ;;\n  "simctl runtime list -j") echo '{}' ;;\n  "xctrace list devices") cat "${dir}/xctrace.txt" ;;\n  *) echo "stand-in xcrun: unexpected $*" >&2; exit 2 ;;\nesac\n`);
  sh('plutil', `name=$(basename "$(dirname "$(dirname "$(dirname "$5")")")" .simdevicetype)\ncat "${dir}/caps-$name.json"\n`);
  sh('adb', `echo "adb $*" >> "${log}"\nif [ "$1" = devices ]; then cat "${dir}/adb.txt"; exit 0; fi\nexit 1\n`);
  sh('emulator', `echo "emulator $*" >> "${log}"\n[ "$1" = "-list-avds" ] && cat "${dir}/avds.txt"\n`);
  sh('lsof', LSOF_NONE);
  sh('sandbox-exec', NO_SANDBOX);
  return { bin, log, env: { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, ANDROID_HOME: join(bin, 'no-sdk'), ANDROID_SDK_ROOT: join(bin, 'no-sdk') } };
}

// Stand-ins that keep state, so a boot and a shutdown change what the next probe answers. State lives in <bin>/state:
// ios-booted.txt (udids), emus.json (serial -> avd name), listening.txt (ports), session.txt (launchctl managername),
// and the switches fail-boot.txt, fail-bootstatus.txt, hang-bootstatus.txt, still-booting.txt (the one serial that does not finish booting, or empty for every emulator the stand-in has started), name-of-<serial>.txt, slow-end.txt (ms an emulator stays
// listed after a kill, silent on its console, as a real one does for about 1500, and longer while its process runs on), slow-exit.txt
// (ms its process runs on after a SIGTERM or a kill; a real one takes about 2000 after a kill), fail-adb.txt (adb exits 1), hold-listing.txt (while it exists, a started emulator runs but neither adb nor its ports show it), fail-load.txt and silent-load.txt (a saved state that exists does not load, or the emulator
// starts without saying it loaded one), refuse-save.txt (what the console answers to a save), fail-delete.txt (the udid or runtime id that simctl cannot delete), hold-shutdown.txt (while it exists, a
// shutdown or a kill does not answer and the device runs on), kill-caller.txt (an emulator kill sends SIGKILL to the dibs that asks and ends
// nothing) and hold.txt (xcrun and emulator commands, one per line, that do not answer until their
// line is gone; an xcrun one is named without `xcrun`), boot-raced.txt (a simctl boot boots the simulator and answers 149, already booted,
// as when another call won the race) and shutdown-already.txt (a simctl shutdown answers with the code in the file and changes nothing,
// as for a simulator that is shut down already). Every call is appended to calls.log before it is held.
// The stand-in emulator writes ended-<pid>.txt as its process ends. A signal cannot tell a test that: it also succeeds on an ended process
// whose parent has not read its end yet, and in dibs run --boot that parent is dibs.
// The stand-in emulator stays alive until `adb emu kill` ends it, as a real one does, or until the test process that made
// it is gone: dibs starts it detached, so an interrupt does not reach it, and nothing else knows every one that was started.
// A held command ends with the test process too.
export function stubLifecycle(o: Parameters<typeof stubDiscovery>[0] & { runtimes?: unknown; aqua?: boolean }) {
  const t = stubDiscovery(o);
  const state = join(t.bin, 'state');
  mkdirSync(state);
  writeFileSync(join(state, 'ios-booted.txt'), '');
  writeFileSync(join(state, 'emus.json'), '{}');
  writeFileSync(join(state, 'listening.txt'), '');
  writeFileSync(join(state, 'session.txt'), o.aqua === false ? 'Background' : 'Aqua');
  writeFileSync(join(t.bin, 'data', 'runtimes.json'), JSON.stringify(o.runtimes ?? {}));
  // sh starts Node, because macOS cannot run a script whose #! path has a space. To Node the line with exec is a string and a comment.
  const node = (name: string, body: string) => {
    writeFileSync(join(t.bin, name), `#!/bin/sh\n':' //; exec "${process.execPath}" "$0" "$@"\nconst fs = require('node:fs');\nconst bin = ${JSON.stringify(t.bin)};\nconst state = bin + '/state';\nconst data = bin + '/data';\nconst log = (s) => fs.appendFileSync(bin + '/calls.log', s + '\\n');\nconst args = process.argv.slice(2);\nconst read = (f, d = '') => { try { return fs.readFileSync(state + '/' + f, 'utf8'); } catch { return d; } };\nconst has = (f) => fs.existsSync(state + '/' + f);\nconst emus = () => JSON.parse(read('emus.json', '{}'));\n// Renamed into place: another stand-in or the test may read it at any moment.\nconst put = (f, text) => { const tmp = state + '/next.' + process.pid; fs.writeFileSync(tmp, text); fs.renameSync(tmp, state + '/' + f); };\nconst saveEmus = (e) => put('emus.json', JSON.stringify(e));\nconst booted = () => read('ios-booted.txt').split('\\n').filter(Boolean);\nconst saveBooted = (b) => put('ios-booted.txt', b.join('\\n'));\nconst endWithTest = () => { try { process.kill(${process.pid}, 0); } catch { process.exit(); } };\nconst held = (cmd) => { for (; read('hold.txt').split('\\n').some((h) => h && cmd.startsWith(h)); endWithTest()) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); };\nconst heldShutdown = () => { for (; has('hold-shutdown.txt'); endWithTest()) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); };\n${body}`);
    chmodSync(join(t.bin, name), 0o755);
  };
  node('xcrun', `
log('xcrun ' + args.join(' '));
const cmd = args.join(' ');
held(cmd);
const patched = (file) => { const j = JSON.parse(fs.readFileSync(data + '/' + file, 'utf8')); for (const ds of Object.values(j.devices)) for (const d of ds) d.state = booted().includes(d.udid) ? 'Booted' : 'Shutdown'; return j; };
if (cmd === 'simctl list -j') { const j = patched('simctl.json'); console.log(JSON.stringify(j)); }
else if (cmd === 'simctl list devices -j') console.log(JSON.stringify(patched('simctl.json')));
else if (cmd === 'simctl runtime list -j') console.log(fs.readFileSync(data + '/runtimes.json', 'utf8'));
else if (cmd === 'xctrace list devices') console.log(fs.readFileSync(data + '/xctrace.txt', 'utf8'));
else if (cmd === 'simctl help') { /* the real-device suite asks whether there is a simctl */ }
else if (args[1] === 'boot') { if (has('fail-boot.txt')) { console.error('Unable to boot device'); process.exit(1); } saveBooted([...booted(), args[2]]); if (has('boot-raced.txt')) { console.error('Unable to boot device in current state: Booted'); process.exit(149); } }
else if (args[1] === 'bootstatus') { if (has('fail-bootstatus.txt')) { console.error('The device did not boot'); process.exit(1); } if (has('hang-bootstatus.txt')) setTimeout(() => {}, 60000); else { if (args.includes('-b') && !booted().includes(args[2])) saveBooted([...booted(), args[2]]); process.exit(0); } }
else if (args[1] === 'shutdown') { if (has('shutdown-already.txt')) { console.error('Unable to shutdown device in current state: Shutdown'); process.exit(Number(read('shutdown-already.txt'))); } heldShutdown(); saveBooted(booted().filter((u) => u !== args[2])); }
else if (args[1] === 'delete' || (args[1] === 'runtime' && args[2] === 'delete')) { // only logged
  // What simctl answers for a simulator whose folder it may not move (Xcode 27, 2026-12-26).
  if (read('fail-delete.txt') === args.at(-1)) { console.error('An error was encountered processing the command (domain=NSCocoaErrorDomain, code=513):\\n“data” couldn’t be moved because you don’t have permission to access “Deleting-45837D7A-3A23-4A02-8DF1-164A25AE2F41”.'); process.exit(1); }
}
else { console.error('stand-in xcrun: unexpected ' + cmd); process.exit(2); }
`);
  node('adb', `
log('adb ' + args.join(' '));
if (has('fail-adb.txt')) { console.error('adb: cannot connect to daemon'); process.exit(1); }
const e = emus();
const ended = (s) => { const pid = read('pid-' + s + '.txt'); return !pid || has('ended-' + pid + '.txt'); };
for (const s of Object.keys(e)) if (Date.now() > Number(read('ending-' + s + '.txt', 'Infinity')) && ended(s)) delete e[s];
if (args[0] === 'version') console.log('Android Debug Bridge');
else if (args[0] === 'devices') { console.log('List of devices attached'); for (const s of Object.keys(e)) console.log(s + '\\tdevice'); }
else if (args[0] === '-s') {
  const serial = args[1];
  const name = read('name-of-' + serial + '.txt').trim() || e[serial];
  if (!(serial in e)) { console.error('adb: device \\'' + serial + '\\' not found'); process.exit(1); }
  if (has('ending-' + serial + '.txt')) process.exit(0); // what a real one answers: nothing
  if (args[2] === 'shell') console.log(has('still-booting.txt') && (read('still-booting.txt') || (has('pid-' + serial + '.txt') && serial)) === serial ? '' : '1');
  else if (args[2] === 'emu' && args[3] === 'avd' && args[4] === 'snapshot' && args[5] === 'save') {
    if (has('refuse-save.txt')) console.log(read('refuse-save.txt').trim()); // adb exits 0 all the same
    else { const dir = process.env.ANDROID_AVD_HOME + '/' + name + '.avd/snapshots/' + args[6]; fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(dir + '/snapshot.pb', ''); console.log('OK'); }
  }
  else if (args[2] === 'emu' && args[3] === 'avd') console.log(name + '\\nOK');
  // An emulator listed only by a test's emus.json has no recorded process: its id reads as 0, which means adb's whole process group.
  else if (args[2] === 'emu' && args[3] === 'kill') { if (has('kill-caller.txt')) { process.kill(process.ppid, 'SIGKILL'); process.exit(1); } heldShutdown(); const pid = Number(read('pid-' + serial + '.txt')); try { if (pid) process.kill(pid, 'SIGTERM'); } catch {} if (has('slow-end.txt')) fs.writeFileSync(state + '/ending-' + serial + '.txt', String(Date.now() + Number(read('slow-end.txt')))); else { delete e[serial]; saveEmus(e); } console.log('OK: killing emulator, bye bye'); }
  else process.exit(1);
} else process.exit(1);
`);
  node('emulator', `
log('emulator ' + args.join(' '));
held('emulator ' + args.join(' '));
if (args[0] === '-list-avds') { process.stdout.write(fs.readFileSync(data + '/avds.txt', 'utf8')); process.exit(0); }
const avd = args[args.indexOf('-avd') + 1];
const port = args[args.indexOf('-port') + 1];
if (has('fail-emulator.txt')) process.exit(1);
process.on('exit', () => fs.writeFileSync(state + '/ended-' + process.pid + '.txt', ''));
process.on('SIGTERM', () => setTimeout(() => process.exit(), Number(read('slow-exit.txt', '0')))); // before the listing: a kill can follow it at once
// The lines emulator 37.3 logs about a saved state (2026-12-25). With -force-snapshot-load a state that does not load is deleted, and it exits 0;
// without the flag it starts from scratch.
console.log('INFO         | Android emulator version 37.3.10.0 (build_id 16970787) (CL:N/A)');
if (args.includes('-snapshot')) {
  const state_ = args[args.indexOf('-snapshot') + 1];
  const dir = process.env.ANDROID_AVD_HOME + '/' + avd + '.avd/snapshots/' + state_;
  const why = !fs.existsSync(dir + '/snapshot.pb') ? "snapshot doesn't exist" : has('fail-load.txt') ? 'different renderer configured' : null;
  if (why) {
    console.log("WARNING      | Failed to load snapshot '" + state_ + "'\\nWARNING      | Failed to load snapshot, because '" + why + "'; Emulator will delete existing snapshot and exit.");
    if (args.includes('-force-snapshot-load')) { fs.rmSync(dir, { recursive: true, force: true }); process.exit(0); }
  }
  if (!why && !has('silent-load.txt')) console.log("INFO         | Successfully loaded snapshot '" + state_ + "' using 908 ms");
}
put('pid-emulator-' + port + '.txt', String(process.pid)); // before the listing: a test that sees it listed reads its pid
const list = () => {
  if (has('hold-listing.txt')) return setTimeout(list, 20);
  saveEmus({ ...emus(), ['emulator-' + port]: avd });
  fs.rmSync(state + '/ending-emulator-' + port + '.txt', { force: true });
};
list();
setInterval(endWithTest, 200);
`);
  // One line per caller, so a test can tell how many dibs processes wait for a port.
  node('lsof', `
fs.appendFileSync(state + '/lsof-callers.txt', process.ppid + '\\n');
const ports = read('listening.txt').split('\\n').filter(Boolean);
if (ports.length === 0) {
  if (args.includes('-V')) console.log(${JSON.stringify(NOTHING_LISTENS.join('\n'))});
  process.exitCode = 1;
}
for (const p of ports) console.log('n*:' + p);
`);
  node('launchctl', `console.log(read('session.txt'));`);
  // Renamed into place: a held stand-in that read a half-written hold.txt would go on.
  const set = (file: string, text = '') => {
    writeFileSync(join(t.bin, 'next'), text);
    renameSync(join(t.bin, 'next'), join(state, file));
  };
  const callLog = () => {
    try {
      return readFileSync(t.log, 'utf8');
    } catch {
      return '';
    }
  };
  return { ...t, state, set, callLog, booted: () => readFileSync(join(state, 'ios-booted.txt'), 'utf8').split('\n').filter(Boolean), emus: () => JSON.parse(readFileSync(join(state, 'emus.json'), 'utf8')) as Record<string, string> };
}
