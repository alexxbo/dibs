// Loaded into a dibs process before dibs itself (`timeless` in helpers.ts): the clock its time limits are measured by stands still while the file
// exists. The clock also runs once the test process is gone, or a killed test run would leave a dibs that never gives up.
import { existsSync } from 'node:fs';

const { now } = Date;
const stoppedAt = now();
Date.now = () => (process.ppid !== 1 && existsSync(process.env.DIBS_TEST_CLOCK_STOPPED!) ? stoppedAt : now());
