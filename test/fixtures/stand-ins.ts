// What the stateful stand-ins of stubLifecycle (helpers.ts, which documents their switches) answer. The stand-in scripts run it in a
// process of their own, the boot tests with a controlled clock (controlled.ts) in theirs, so the two cannot drift apart.
import * as fs from 'node:fs';

export type Answer = { out?: string; err?: string; status?: number; hang?: boolean };

// `end` runs for an `adb emu kill`: it ends the process of that emulator, if it has one.
export type Machine = { bin: string; now: () => number; avdHome: string; end: (serial: string) => void; killCaller: () => void };

const NOTHING_LISTENS = 'lsof: Internet address not located: TCP\nlsof: TCP state not located: LISTEN';

export function state(bin: string) {
  const dir = `${bin}/state`;
  const read = (f: string, d = '') => { try { return fs.readFileSync(`${dir}/${f}`, 'utf8'); } catch { return d; } };
  // Renamed into place: another stand-in or the test may read it at any moment.
  const put = (f: string, text: string) => { const tmp = `${dir}/next.${process.pid}`; fs.writeFileSync(tmp, text); fs.renameSync(tmp, `${dir}/${f}`); };
  return {
    dir, read, put,
    has: (f: string) => fs.existsSync(`${dir}/${f}`),
    log: (line: string) => fs.appendFileSync(`${bin}/calls.log`, `${line}\n`),
    emus: () => JSON.parse(read('emus.json', '{}')) as Record<string, string>,
    saveEmus: (e: Record<string, string>) => put('emus.json', JSON.stringify(e)),
    booted: () => read('ios-booted.txt').split('\n').filter(Boolean),
    saveBooted: (b: string[]) => put('ios-booted.txt', b.join('\n')),
    // Whether a command that hold.txt names, or a shutdown or kill under hold-shutdown.txt, may not answer yet.
    held: (command: string) => read('hold.txt').split('\n').some((h) => h && command.startsWith(h)),
    shutdownHeld: () => fs.existsSync(`${dir}/hold-shutdown.txt`),
  };
}

export const isShutdown = (args: string[]): boolean => args[1] === 'shutdown' || (args[2] === 'emu' && args[3] === 'kill');

export function xcrun(m: Machine, args: string[]): Answer {
  const s = state(m.bin);
  const data = (file: string) => fs.readFileSync(`${m.bin}/data/${file}`, 'utf8');
  const cmd = args.join(' ');
  const patched = () => {
    const j = JSON.parse(data('simctl.json'));
    for (const ds of Object.values(j.devices) as { udid: string; state: string }[][]) for (const d of ds) d.state = s.booted().includes(d.udid) ? 'Booted' : 'Shutdown';
    return { out: JSON.stringify(j) };
  };
  if (cmd === 'simctl list -j' || cmd === 'simctl list devices -j') return patched();
  if (cmd === 'simctl runtime list -j') return { out: data('runtimes.json') };
  if (cmd === 'xctrace list devices') return { out: data('xctrace.txt') };
  if (cmd === 'simctl help') return {}; // the real-device suite asks whether there is a simctl
  if (args[1] === 'boot') {
    if (s.has('fail-boot.txt')) return { err: 'Unable to boot device', status: 1 };
    s.saveBooted([...s.booted(), args[2]!]);
    return s.has('boot-raced.txt') ? { err: 'Unable to boot device in current state: Booted', status: 149 } : {};
  }
  if (args[1] === 'bootstatus') {
    if (s.has('fail-bootstatus.txt')) return { err: 'The device did not boot', status: 1 };
    if (s.has('hang-bootstatus.txt')) return { hang: true };
    if (args.includes('-b') && !s.booted().includes(args[2]!)) s.saveBooted([...s.booted(), args[2]!]);
    return {};
  }
  if (args[1] === 'shutdown') {
    if (s.has('shutdown-already.txt')) return { err: 'Unable to shutdown device in current state: Shutdown', status: Number(s.read('shutdown-already.txt')) };
    s.saveBooted(s.booted().filter((u) => u !== args[2]));
    return {};
  }
  if (args[1] === 'delete' || (args[1] === 'runtime' && args[2] === 'delete')) { // only logged
    // What simctl answers for a simulator whose folder it may not move (Xcode 27, 2026-12-26).
    return s.read('fail-delete.txt') === args.at(-1)
      ? { err: 'An error was encountered processing the command (domain=NSCocoaErrorDomain, code=513):\n“data” couldn’t be moved because you don’t have permission to access “Deleting-45837D7A-3A23-4A02-8DF1-164A25AE2F41”.', status: 1 }
      : {};
  }
  return { err: `stand-in xcrun: unexpected ${cmd}`, status: 2 };
}

export function adb(m: Machine, args: string[]): Answer {
  const s = state(m.bin);
  if (s.has('fail-adb.txt')) return { err: 'adb: cannot connect to daemon', status: 1 };
  const e = s.emus();
  const ended = (serial: string) => { const pid = s.read(`pid-${serial}.txt`); return !pid || s.has(`ended-${pid}.txt`); };
  for (const serial of Object.keys(e)) if (m.now() > Number(s.read(`ending-${serial}.txt`, 'Infinity')) && ended(serial)) delete e[serial];
  if (args[0] === 'version') return { out: 'Android Debug Bridge' };
  if (args[0] === 'devices') return { out: ['List of devices attached', ...Object.keys(e).map((serial) => `${serial}\tdevice`)].join('\n') };
  if (args[0] !== '-s') return { status: 1 };
  const serial = args[1]!;
  const name = s.read(`name-of-${serial}.txt`).trim() || e[serial];
  if (!(serial in e)) return { err: `adb: device '${serial}' not found`, status: 1 };
  if (s.has(`ending-${serial}.txt`)) return {}; // what a real one answers: nothing
  if (args[2] === 'shell') {
    const booting = s.has('still-booting.txt') && (s.read('still-booting.txt') || (s.has(`pid-${serial}.txt`) && serial)) === serial;
    return { out: booting ? '' : '1' };
  }
  if (args[2] === 'emu' && args[3] === 'avd' && args[4] === 'snapshot' && args[5] === 'save') {
    if (s.has('refuse-save.txt')) return { out: s.read('refuse-save.txt').trim() }; // adb exits 0 all the same
    const dir = `${m.avdHome}/${name}.avd/snapshots/${args[6]}`;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(`${dir}/snapshot.pb`, '');
    return { out: 'OK' };
  }
  if (args[2] === 'emu' && args[3] === 'avd') return { out: `${name}\nOK` };
  if (args[2] === 'emu' && args[3] === 'kill') {
    if (s.has('kill-caller.txt')) { m.killCaller(); return { status: 1 }; }
    m.end(serial);
    if (s.has('slow-end.txt')) fs.writeFileSync(`${s.dir}/ending-${serial}.txt`, String(m.now() + Number(s.read('slow-end.txt'))));
    else { delete e[serial]; s.saveEmus(e); }
    return { out: 'OK: killing emulator, bye bye' };
  }
  return { status: 1 };
}

export function lsof(bin: string, args: string[]): Answer {
  const ports = state(bin).read('listening.txt').split('\n').filter(Boolean);
  if (ports.length === 0) return { out: args.includes('-V') ? NOTHING_LISTENS : '', status: 1 };
  return { out: ports.map((p) => `n*:${p}`).join('\n') };
}

// What a start of the emulator logs about a saved state, and whether it ends at once (emulator 37.3, 2026-12-25). With
// -force-snapshot-load a state that does not load is deleted, and it exits 0; without the flag it starts from scratch.
export function emulatorStart(bin: string, avdHome: string, args: string[]): { out: string[]; exits: number | null } {
  const s = state(bin);
  if (s.has('fail-emulator.txt')) return { out: [], exits: 1 };
  const out = ['INFO         | Android emulator version 37.3.10.0 (build_id 16970787) (CL:N/A)'];
  if (args.includes('-snapshot')) {
    const name = args[args.indexOf('-snapshot') + 1]!;
    const dir = `${avdHome}/${args[args.indexOf('-avd') + 1]}.avd/snapshots/${name}`;
    const why = !fs.existsSync(`${dir}/snapshot.pb`) ? "snapshot doesn't exist" : s.has('fail-load.txt') ? 'different renderer configured' : null;
    if (why) {
      out.push(`WARNING      | Failed to load snapshot '${name}'\nWARNING      | Failed to load snapshot, because '${why}'; Emulator will delete existing snapshot and exit.`);
      if (args.includes('-force-snapshot-load')) { fs.rmSync(dir, { recursive: true, force: true }); return { out, exits: 0 }; }
    }
    if (!why && !s.has('silent-load.txt')) out.push(`INFO         | Successfully loaded snapshot '${name}' using 908 ms`);
  }
  return { out, exits: null };
}
