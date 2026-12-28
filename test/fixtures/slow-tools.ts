// `cli` in helpers.ts loads it into each dibs process it starts, before dibs itself. dibs gives the real adb 2 s to answer a kill, which takes it
// milliseconds, but the stand-ins are Node scripts: on a busy GitHub runner the start of one alone took longer, and a take --boot then rightly
// failed. Not without a limit: a dibs that waits for a stand-in that a test holds must still end, or `until` waits for good.
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const { spawnSync } = childProcess;
childProcess.spawnSync = ((cmd: string, args: string[], options: { timeout?: number }) =>
  spawnSync(cmd, args, { ...options, timeout: Math.max(options.timeout ?? 0, 60_000) })) as typeof spawnSync;
syncBuiltinESMExports();
