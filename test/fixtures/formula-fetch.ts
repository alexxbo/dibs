// Stands in for GitHub in every process that loads it, also the detached one of the update check: fetch answers with the
// file DIBS_TEST_FORMULA names, and a request for a release tarball with the one DIBS_TEST_TARBALL names, or fails as without a
// network when that is empty, or with the status DIBS_TEST_STATUS names, and notes each request. Each command
// also notes the check processes it starts: it has started them all when it ends, which a request of theirs does not tell.
import child from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const spawn = child.spawn;
child.spawn = ((...call: Parameters<typeof spawn>) => {
  if (Array.isArray(call[1]) && call[1].includes('--check')) appendFileSync(`${process.env.DIBS_TEST_FETCHES!}.started`, 'check\n');
  return spawn(...call);
}) as typeof spawn;
syncBuiltinESMExports();

globalThis.fetch = async (url, init) => {
  const agent = new Headers(init?.headers).get('user-agent');
  appendFileSync(process.env.DIBS_TEST_FETCHES!, `${JSON.stringify({ url: String(url), agent })}\n`);
  const file = String(url).endsWith('.tgz') ? process.env.DIBS_TEST_TARBALL : process.env.DIBS_TEST_FORMULA;
  if (file === '') throw new TypeError('fetch failed', { cause: new Error(`getaddrinfo ENOTFOUND ${new URL(String(url)).host}`) });
  if (process.env.DIBS_TEST_STATUS) return new Response('', { status: Number(process.env.DIBS_TEST_STATUS) });
  return new Response(readFileSync(file!));
};
