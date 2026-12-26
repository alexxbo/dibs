// Loaded into a dibs process before dibs itself (`watched` in helpers.ts): it logs when that call asks for the write lock of the
// registry and when it rolls back. Each line is written before SQLite gets the statement, so a call that has logged its BEGIN has done
// everything that comes before it, also while it still waits for the lock.
import { appendFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const { exec } = DatabaseSync.prototype;
DatabaseSync.prototype.exec = function (sql: string) {
  if (sql === 'BEGIN IMMEDIATE' || sql === 'ROLLBACK') appendFileSync(process.env.DIBS_TEST_TRANSACTIONS!, `${sql}\n`);
  return exec.call(this, sql);
};
