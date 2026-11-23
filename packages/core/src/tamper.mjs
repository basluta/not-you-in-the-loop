// Snapshot and tamper detection around each builder run (design §5.5 steps 2 and 4).
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, readlink, rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { matchAny } from './glob.mjs';
import { git, headSha, currentBranch, inProgressOps, gitPath } from './git.mjs';
import { writeFileAtomic } from './fs-atomic.mjs';

/** @typedef {import('./types.mjs').Snapshot} Snapshot */
/** @typedef {import('./types.mjs').Violation} Violation */
/** @typedef {import('./types.mjs').ResolvedConfig} ResolvedConfig */
/** @typedef {import('./state-store.mjs').Store} Store */
/** @typedef {Record<string, string>} Fingerprints */

/** Harness files that legitimately change while the builder runs. */
const NYITL_IGNORED = (/** @type {string} */ p) => p === 'control.json' || p === 'active-iteration.json' || p === 'tmp' || p.startsWith('tmp/');
const GLOB_CHARS = /[*?[]/;

/** @param {string|Buffer} data */
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/**
 * The fingerprint of one path: file content, symlink target, or `absent`.
 * @param {string} abs
 * @returns {Promise<string>}
 */
async function fingerprintOf(abs) {
  let st;
  try {
    st = await lstat(abs);
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return 'absent';
    throw e;
  }
  if (st.isSymbolicLink()) return sha256(`symlink:${await readlink(abs)}`);
  if (st.isDirectory()) return 'directory';
  return sha256(await readFile(abs));
}

/**
 * Fingerprints every file under `dir`, keyed by `/`-separated relative path.
 * @param {string} dir
 * @param {(rel: string) => boolean} [skip]
 * @returns {Promise<Fingerprints>}
 */
async function walk(dir, skip = () => false) {
  /** @type {Fingerprints} */
  const out = {};
  /** @param {string} rel */
  const visit = async (rel) => {
    let entries;
    try {
      entries = await readdir(rel ? join(dir, rel) : dir, { withFileTypes: true });
    } catch (e) {
      const code = /** @type {NodeJS.ErrnoException} */ (e).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return;
      throw e;
    }
    for (const e of entries) {
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (skip(child)) continue;
      if (e.isDirectory()) await visit(child);
      else out[child] = await fingerprintOf(join(dir, child));
    }
  };
  await visit('');
  return out;
}

/**
 * `tamper.watch` fingerprints: literal paths (`absent` when missing) and the
 * files matching each glob under its static prefix.
 * @param {string} repo
 * @param {string[]} watch
 * @returns {Promise<Fingerprints>}
 */
async function watchFingerprints(repo, watch) {
  /** @type {Fingerprints} */
  const out = {};
  for (const pattern of watch) {
    if (!GLOB_CHARS.test(pattern)) {
      out[pattern] = await fingerprintOf(join(repo, pattern));
      continue;
    }
    const segments = pattern.split('/');
    const firstGlob = segments.findIndex((s) => GLOB_CHARS.test(s));
    const prefix = segments.slice(0, firstGlob).join('/');
    const files = await walk(prefix ? join(repo, prefix) : repo, (rel) => rel === '.git' || rel.startsWith('.git/'));
    for (const [rel, fp] of Object.entries(files)) {
      const path = prefix ? `${prefix}/${rel}` : rel;
      if (matchAny([pattern], path)) out[path] = fp;
    }
  }
  return out;
}

/**
 * @param {string} repo
 * @param {Store} store
 * @param {ResolvedConfig} config
 * @returns {Promise<Record<string, Fingerprints>>}
 */
async function fingerprintAll(repo, store, config) {
  const hooksDir = await gitPath(repo, 'hooks');
  const refs = await git(repo, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/nyitl']);
  return {
    nyitl: await walk(store.paths.dir, NYITL_IGNORED),
    gitConfig: { config: await fingerprintOf(await gitPath(repo, 'config')) },
    gitInfo: await walk(await gitPath(repo, 'info')),
    hooks: { '@dir': sha256(hooksDir), ...(await walk(hooksDir)) },
    nyitlRefs: { refs: sha256(refs.stdout) },
    watch: await watchFingerprints(repo, config.tamper.watch),
  };
}

/**
 * Keys whose fingerprint differs between two maps (added, removed or changed).
 * @param {Fingerprints} before
 * @param {Fingerprints} after
 * @returns {string[]}
 */
function changedKeys(before, after) {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((k) => (before[k] ?? 'absent') !== (after[k] ?? 'absent')).sort();
}

/**
 * Records what the builder must not change, before it runs.
 * @param {{repo: string, store: Store, config: ResolvedConfig, spec: string, iteration: number}} args
 * @returns {Promise<Snapshot>}
 */
export async function takeSnapshot({ repo, store, config, spec, iteration }) {
  let stateCopy = null;
  try {
    stateCopy = await readFile(store.paths.state, 'utf8');
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'ENOENT') throw e;
  }
  return {
    spec,
    iteration,
    preIterHead: /** @type {string} */ (await headSha(repo)),
    branch: (await currentBranch(repo)) ?? '',
    inProgress: await inProgressOps(repo),
    fingerprints: await fingerprintAll(repo, store, config),
    stateCopy,
  };
}

/**
 * Compares the repository with a snapshot, repairs what can be repaired
 * (agent commits, `.nyitl/state.json`, files added to `.nyitl/`) and reports
 * what needs a human (breaker reasons). Always realigns the real index.
 * @param {{repo: string, store: Store, config: ResolvedConfig, snapshot: Snapshot, ignoreLock?: boolean}} args
 * @returns {Promise<{breaker: boolean, reasons: string[], violations: Violation[], headMoved: boolean}>}
 */
export async function checkTamper({ repo, store, config, snapshot, ignoreLock = false }) {
  /** @type {string[]} */
  const reasons = [];
  /** @type {Violation[]} */
  const violations = [];
  let headMoved = false;

  for (const op of await inProgressOps(repo)) {
    if (!snapshot.inProgress.includes(op)) reasons.push(`in-progress:${op}`);
  }
  const branch = (await currentBranch(repo)) ?? '';
  const branchMoved = branch !== snapshot.branch;
  if (branchMoved) reasons.push('branch');
  const head = await headSha(repo);
  if (head !== snapshot.preIterHead && !branchMoved) {
    // The agent committed (or reset): put HEAD back, keep its work in the tree.
    await git(repo, ['reset', '-q', '--mixed', snapshot.preIterHead]);
    violations.push({ path: null, rule: 'agent-commit' });
    headMoved = true;
  }

  const now = await fingerprintAll(repo, store, config);
  const before = snapshot.fingerprints;
  if (changedKeys(before.gitConfig ?? {}, now.gitConfig).length) reasons.push('git-config');
  if (changedKeys(before.gitInfo ?? {}, now.gitInfo).length) reasons.push('git-info');
  if (changedKeys(before.hooks ?? {}, now.hooks).length) reasons.push('hooks');
  if (changedKeys(before.nyitlRefs ?? {}, now.nyitlRefs).length) reasons.push('nyitl-refs');
  for (const path of changedKeys(before.watch ?? {}, now.watch)) reasons.push(`watch:${path}`);

  await mkdir(store.paths.dir, { recursive: true });
  const nyitlBefore = before.nyitl ?? {};
  let lockTouched = false;
  let receiptsTouched = false;
  for (const rel of changedKeys(nyitlBefore, now.nyitl)) {
    const existed = rel in nyitlBefore;
    if (rel === 'state.json') {
      if (snapshot.stateCopy === null) await rm(store.paths.state, { force: true });
      else await writeFileAtomic(store.paths.state, snapshot.stateCopy);
      violations.push({ path: '.nyitl/state.json', rule: 'nyitl-state' });
    } else if (!existed) {
      await rm(join(store.paths.dir, rel), { recursive: true, force: true });
      violations.push({ path: `.nyitl/${rel}`, rule: 'nyitl-added' });
    } else if (rel === 'run.lock') {
      lockTouched = true;
    } else if (rel.startsWith('receipts/') || rel === 'last-receipt.json') {
      receiptsTouched = true;
    } else {
      violations.push({ path: `.nyitl/${rel}`, rule: 'nyitl-state' });
    }
  }
  if (lockTouched && !ignoreLock) reasons.push('lock');
  if (receiptsTouched) reasons.push('receipts');

  await git(repo, ['reset', '-q']);
  return { breaker: reasons.length > 0, reasons, violations, headMoved };
}
