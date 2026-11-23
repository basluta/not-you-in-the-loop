// npm test: run the SPEC-000 suite. Task 21 adds the suites of `built` and `done` specs.
// Node 22 does not recurse into a directory given to --test, so each suite is a glob.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const r = spawnSync(process.execPath, ['--test', 'tests/specs/SPEC-000/**/*.test.mjs'], { cwd: root, stdio: 'inherit' });
process.exit(r.status ?? 1);
