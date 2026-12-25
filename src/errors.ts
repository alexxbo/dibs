export type ErrorCode =
  | 'busy'
  | 'unknown-resource'
  | 'not-owner'
  | 'pool-timeout'
  | 'booted-without-lease'
  | 'no-free-port'
  | 'probe-failed'
  | 'unknown-lease'
  | 'doctor-findings'
  | 'registry-locked'
  | 'not-booted'
  | 'boot-failed'
  | 'capacity'
  | 'save-failed';

export class MachineError extends Error {
  code: ErrorCode;
  detail: unknown;
  constructor(code: ErrorCode, message: string, detail?: unknown) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

// One code per cause: callers branch on these numbers. 1 stays "usage or other failure"; 2, 3, 4 and 5 keep their old meaning.
export const EXIT: Record<ErrorCode, number> = {
  busy: 2,
  'unknown-resource': 3,
  'not-owner': 4,
  'pool-timeout': 5,
  'booted-without-lease': 6,
  'no-free-port': 7,
  'probe-failed': 8,
  'unknown-lease': 9,
  'doctor-findings': 10,
  'registry-locked': 11,
  'not-booted': 12,
  'boot-failed': 13,
  capacity: 14,
  'save-failed': 15,
};
