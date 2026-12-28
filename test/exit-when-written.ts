// `npm test` loads this into the runner and into the process of each test file. With --test-force-exit Node ends a process that still has output
// to write to a pipe, so a busy reader never gets the last results of a file, or the summary (nodejs/node#67149). Needed while the tests run on
// a Node that does not wait by itself: 24.24.0 does not, 26.15.1 does.
const exit = process.exit;
// The arguments go on as they came: an explicit undefined would clear process.exitCode, and a failed run would exit 0.
process.exit = ((...args: Parameters<typeof exit>) => process.stdout.write('', () => exit(...args))) as typeof exit;
