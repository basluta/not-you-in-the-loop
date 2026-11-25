// npm test: run the SPEC-000 suite plus the suites of every `built` or `done`
// task spec. The locked tests of a `ready`, unimplemented spec never break it.
// Node 22 does not recurse into a directory given to --test, so each suite is a glob.
import { spawnSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadSpecIndex } from '../packages/core/src/spec-index.mjs';

/** @typedef {import('../packages/core/src/types.mjs').IndexedSpec} IndexedSpec */

const MASTER_SUITE = 'tests/specs/SPEC-000';

/**
 * The suites `npm test` runs: SPEC-000's, then `tests/specs/<id>` for every
 * `built` or `done` task spec whose directory exists, in ID order.
 * @param {Map<string, IndexedSpec>} index
 * @param {string[]} existingDirs repo-relative suite directories, e.g. `tests/specs/SPEC-001`
 * @returns {string[]}
 */
export function selectSuites(index, existingDirs) {
  const existing = new Set(existingDirs);
  const suites = [MASTER_SUITE];
  for (const id of [...index.keys()].sort()) {
    const fm = /** @type {IndexedSpec} */ (index.get(id)).parsed.frontmatter;
    const dir = `tests/specs/${id}`;
    if (fm.kind === 'task' && (fm.status === 'built' || fm.status === 'done') && existing.has(dir)) suites.push(dir);
  }
  return suites;
}

/**
 * True when `argv1` (the script path node was started with) is this module.
 * Both sides are canonicalized: through a symlinked checkout (macOS /tmp is
 * one) argv[1] keeps the link while import.meta.url is already resolved, and
 * a plain comparison would make `npm test` exit 0 without running anything.
 * @param {string|undefined} argv1
 * @param {string} moduleUrl
 */
export function isEntryPoint(argv1, moduleUrl) {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isEntryPoint(process.argv[1], import.meta.url)) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const entries = await readdir(new URL('../tests/specs/', import.meta.url), { withFileTypes: true });
  const dirs = entries.filter((e) => e.isDirectory()).map((e) => `tests/specs/${e.name}`);
  const suites = selectSuites(await loadSpecIndex(root, 'specs'), dirs);
  const r = spawnSync(process.execPath, ['--test', ...suites.map((s) => `${s}/**/*.test.mjs`)], { cwd: root, stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
