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
  await import('./cli.ts');
}
