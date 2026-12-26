import { constants } from 'node:os';
import { setImmediate as turn, setTimeout as sleep } from 'node:timers/promises';

export const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const;

// The exit code is the one a shell reports for a process this signal killed.
export class Interrupted extends Error {
  exit: number;
  detail: { signal: NodeJS.Signals };
  constructor(signal: (typeof SIGNALS)[number]) {
    super(`${signal} came before the boot was done: what this call leased is given back, unless another call of its owner uses it`);
    this.exit = 128 + constants.signals[signal];
    this.detail = { signal };
  }
}

// From here on a signal aborts `stop` and no longer ends dibs, for as long as it runs: every wait must listen to `stop`.
export function catchSignals(stop: AbortController): void {
  for (const s of SIGNALS) process.on(s, () => stop.abort(new Interrupted(s)));
}

export const pause = (ms: number, stop: AbortSignal): Promise<void> => sleep(ms, undefined, { signal: stop }).catch(() => stop.throwIfAborted());

// A signal that came during a synchronous call reaches its handler only when the event loop polls. The first turn can end
// before the next poll, the second cannot.
export const signalsSeen = async (): Promise<void> => {
  await turn();
  await turn();
};
