// Loaded into a dibs process before dibs itself (`clocked` in helpers.ts): the clock its time limits are measured by stands still while the file
// exists. The clock also runs once the test process is gone, or a killed test run would leave a dibs that never gives up.
import { existsSync } from 'node:fs';
import './slow-tools.ts';

const { now } = Date;
let stoppedAt: number | undefined;
Date.now = () => (process.ppid !== 1 && existsSync(process.env.DIBS_TEST_CLOCK_STOPPED!) ? (stoppedAt ??= now()) : now());
