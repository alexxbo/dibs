#!/usr/bin/env node
// No static import here: an older Node must reach the version check before it loads anything it lacks (node:sqlite).
// For the same reason the first line passes no flag: an older Node refuses one it does not know, with its own exit 9.
if (Number(process.versions.node.split('.')[0]) < 24) {
  console.error(JSON.stringify({ error: 'error', message: `dibs needs Node.js 24 or later; this is Node.js ${process.versions.node} (${process.execPath})` }));
  process.exitCode = 1;
} else {
  // stderr carries the error JSON, so node:sqlite's experimental warning stays off it.
  process.removeAllListeners('warning').on('warning', (w) => {
    if (w.name !== 'ExperimentalWarning') console.error(w.stack);
  });
  // The release that dibs downloaded, when it is newer. One that does not load leaves this install at work. Once it has set an
  // exit code, its command has run and must not run again.
  const { switchedCli } = await import('./store.ts');
  const switched = switchedCli();
  await (switched
    ? import(switched).catch((e) => {
      if (process.exitCode !== undefined) throw e;
      return import('./cli.ts');
    })
    : import('./cli.ts'));
}
