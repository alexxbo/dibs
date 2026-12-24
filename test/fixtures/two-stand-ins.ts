// A test process that starts two stand-in emulators on one console port, prints their pids and lives until its stdin closes.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { realBootIo } from '../../src/boot.ts';
import { stubLifecycle, until } from '../helpers.ts';

const m = stubLifecycle({ simctl: { devices: {} }, capabilities: {}, xctrace: '', avds: ['avd_one'] });
Object.assign(process.env, m.env);
const io = realBootIo(join(m.bin, 'emulator'), new AbortController().signal);
const recorded = () => {
  try {
    return Number(readFileSync(join(m.state, 'pid-emulator-5554.txt'), 'utf8'));
  } catch {
    return 0;
  }
};
const pids: number[] = [];
for (const which of ['first', 'second']) {
  io.startEmulator(['-avd', 'avd_one', '-port', '5554'], join(m.bin, 'emulator.log'));
  await until(`the ${which} stand-in runs`, () => recorded() > 0 && recorded() !== pids[0]);
  pids.push(recorded());
}
console.log(JSON.stringify(pids));
process.stdin.resume();
