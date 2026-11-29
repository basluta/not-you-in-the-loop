// Snapshot and tamper detection around each builder run (design §5.5 steps 2 and 4).
//
// Everything is read before anything is repaired: no git command that refreshes
// the index (and could run an agent-chosen core.fsmonitor) runs before a config
// change is detected, and nothing is reset when a merge is in progress or the
// config changed, so the human finds the repository as the agent left it.
import { createHash } from 'node:crypto';
import { lstat, stat, readdir, readFile, readlink, rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { matchAny } from './glob.mjs';
import { git, headSha, currentBranch, inProgressOps, gitPath } from './git.mjs';
import { writeFileAtomic } from './fs-atomic.mjs';

/** @typedef {import('./types.mjs').Snapshot} Snapshot */
/** @typedef {import('./types.mjs').Violation} Violation */
/** @typedef {import('./types.mjs').ResolvedConfig} ResolvedConfig */
/** @typedef {import('./state-store.mjs').Store} Store */
/** @typedef {Record<string, string>} Fingerprints */

/** Keys that are never relative paths. */
const ROOT = '/@root';
const HOOKS_DIR = '/@dir';
/** Harness files that legitimately change while the builder runs. */
const NYITL_IGNORED = (/** @type {string} */ p) => p === 'control.json' || p === 'active-iteration.json' || p === 'tmp' || p.startsWith('tmp/');
const GLOB_CHARS = /[*?[]/;

/** @param {string|Buffer} data */
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
/** A map without a prototype, so names like `__proto__` are ordinary keys. */
const newMap = () => /** @type {Fingerprints} */ (Object.create(null));
/** @param {Fingerprints} m @param {string} k */
const get = (m, k) => (Object.hasOwn(m, k) ? m[k] : 'absent');

/**
 * @param {string} abs
 * @param {import('node:fs').Stats} st
 */
async function fileFingerprint(abs, st) {
  // Every permission bit counts: a hook with no owner execute bit stops running.
  const mode = (st.mode & 0o7777).toString(8);
  try {
    return sha256(Buffer.concat([Buffer.from(`file:${mode}:`), await readFile(abs)]));
  } catch (e) {
    const code = /** @type {NodeJS.ErrnoException} */ (e).code;
    // An unreadable file is a fingerprint of its own, so chmod 000 trips the breaker.
    if (code === 'EACCES' || code === 'EPERM') return sha256(`unreadable:${mode}`);
    throw e;
  }
}

/**
 * The fingerprint of one path: a regular file's mode bit and bytes, a
 * symlink's target (and the target file's bytes), `directory`, the mode of a
 * special file (never read: a FIFO would block), or `absent`.
 * @param {string} abs
 * @returns {Promise<string>}
 */
async function fingerprintOf(abs) {
  let st;
  try {
    st = await lstat(abs);
  } catch (e) {
    const code = /** @type {NodeJS.ErrnoException} */ (e).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'absent';
    if (code === 'EACCES' || code === 'EPERM') return 'unreachable';
    throw e;
  }
  if (st.isSymbolicLink()) {
    const target = await readlink(abs);
    let content = '';
    try {
      const ts = await stat(abs);
      if (ts.isFile()) content = await fileFingerprint(abs, ts);
    } catch {
      // dangling or looping link: the target text is the fingerprint
    }
    return sha256(`symlink:${target}:${content}`);
  }
  if (st.isDirectory()) return 'directory';
  if (st.isFile()) return fileFingerprint(abs, st);
  return sha256(`special:${st.mode}`);
}

/**
 * True when `abs` is a symlink whose target is a directory.
 * @param {string} abs
 */
async function isLinkToDir(abs) {
  try {
    return (await lstat(abs)).isSymbolicLink() && (await stat(abs)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Fingerprints the tree under `dir` without following symlinks, keyed by
 * `/`-separated relative path. `/@root` records what `dir` itself is, so a
 * directory swapped for a symlink or a file changes the map. With
 * `followRoot`, a `dir` that is a symlink to a directory is walked through
 * (only the root is followed, so no cycle is possible): a hooks folder or a
 * watched folder kept behind a symlink still has its files fingerprinted.
 * @param {string} dir
 * @param {{skip?: (rel: string) => boolean, dirs?: boolean, want?: (rel: string) => boolean, descend?: (rel: string) => boolean, followRoot?: boolean}} [opts]
 * @returns {Promise<Fingerprints>}
 */
async function walk(dir, opts = {}) {
  const { skip = () => false, dirs = false, want = () => true, descend = () => true, followRoot = false } = opts;
  const out = newMap();
  const root = await fingerprintOf(dir);
  out[ROOT] = root;
  if (root !== 'directory' && !(followRoot && (await isLinkToDir(dir)))) return out;
  /** @param {string} rel */
  const visit = async (rel) => {
    let entries;
    try {
      entries = await readdir(rel ? join(dir, rel) : dir, { withFileTypes: true });
    } catch (e) {
      const code = /** @type {NodeJS.ErrnoException} */ (e).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return;
      if (code === 'EACCES' || code === 'EPERM') {
        out[rel ? `${rel}/@unreadable` : `${ROOT}/@unreadable`] = 'unreadable';
        return;
      }
      throw e;
    }
    for (const e of entries) {
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (skip(child)) continue;
      if (e.isDirectory()) {
        if (dirs) out[child] = 'directory';
        if (descend(child)) await visit(child);
      } else if (want(child)) {
        out[child] = await fingerprintOf(join(dir, child));
      }
    }
  };
  await visit('');
  return out;
}

/**
 * `tamper.watch` fingerprints: literal paths (`absent` when missing) and the
 * files matching each glob, found by walking only its static prefix and only
 * as deep as the pattern can reach.
 * @param {string} repo
 * @param {string[]} watch
 * @returns {Promise<Fingerprints>}
 */
async function watchFingerprints(repo, watch) {
  const out = newMap();
  for (const pattern of watch) {
    if (!GLOB_CHARS.test(pattern)) {
      out[pattern] = await fingerprintOf(join(repo, pattern));
      continue;
    }
    const segments = pattern.split('/');
    const firstGlob = segments.findIndex((s) => GLOB_CHARS.test(s));
    const prefix = segments.slice(0, firstGlob).join('/');
    const recursive = segments.includes('**');
    const maxDepth = segments.length - firstGlob;
    /** @param {string} rel */
    const full = (rel) => (prefix ? `${prefix}/${rel}` : rel);
    /** @param {string} rel */
    const depth = (rel) => rel.split('/').length;
    const files = await walk(prefix ? join(repo, prefix) : repo, {
      // Version control and harness state are never watch targets from the root.
      skip: (rel) => !prefix && ['.git', '.nyitl', 'node_modules'].includes(rel),
      want: (rel) => matchAny([pattern], full(rel)),
      descend: (rel) => recursive || depth(rel) < maxDepth,
      followRoot: true,
    });
    for (const rel of Object.keys(files)) {
      if (rel !== ROOT) out[full(rel)] = files[rel];
    }
    // What the prefix itself is (absent, a folder, a symlink): a prefix that
    // appears as a symlink to a folder of scripts is a change. A trailing `/`
    // never names a file, so the key cannot clash with one.
    if (prefix) out[`${prefix}/`] = files[ROOT];
  }
  return out;
}

/**
 * @param {string} repo
 * @param {Store} store
 * @param {ResolvedConfig} config
 * @param {Snapshot['fingerprints']|null} before when given, a moved hooks dir is not walked
 * @returns {Promise<Record<string, Fingerprints>>}
 */
async function fingerprintAll(repo, store, config, before) {
  const hooksDir = await gitPath(repo, 'hooks');
  const hooksDirId = sha256(hooksDir);
  const hooksMoved = before !== null && get(before.hooks ?? newMap(), HOOKS_DIR) !== hooksDirId;
  const hooks = hooksMoved ? newMap() : await walk(hooksDir, { followRoot: true });
  hooks[HOOKS_DIR] = hooksDirId;
  const refs = await git(repo, ['for-each-ref', '--format=%(refname) %(objectname) %(symref)', 'refs/nyitl']);
  const configFp = newMap();
  configFp.config = await fingerprintOf(await gitPath(repo, 'config'));
  const refsFp = newMap();
  refsFp.refs = sha256(refs.stdout);
  return {
    nyitl: await walk(store.paths.dir, { skip: NYITL_IGNORED, dirs: true }),
    gitConfig: configFp,
    gitInfo: await walk(await gitPath(repo, 'info')),
    hooks,
    nyitlRefs: refsFp,
    watch: await watchFingerprints(repo, config.tamper.watch),
  };
}

/**
 * Keys whose fingerprint differs between two maps (added, removed or changed).
 * @param {Fingerprints|undefined} before
 * @param {Fingerprints} after
 * @returns {string[]}
 */
function changedKeys(before, after) {
  const b = before ?? newMap();
  const keys = new Set([...Object.keys(b), ...Object.keys(after)]);
  return [...keys].filter((k) => get(b, k) !== get(after, k)).sort();
}

/**
 * Records what the builder must not change, before it runs.
 * @param {{repo: string, store: Store, config: ResolvedConfig, spec: string, iteration: number}} args
 * @returns {Promise<Snapshot>}
 */
export async function takeSnapshot({ repo, store, config, spec, iteration }) {
  const preIterHead = await headSha(repo);
  if (!preIterHead) throw new Error('cannot take a snapshot: the repository has no commit yet');
  let stateCopy = null;
  try {
    stateCopy = await readFile(store.paths.state, 'utf8');
  } catch (e) {
    const code = /** @type {NodeJS.ErrnoException} */ (e).code;
    if (code !== 'ENOENT' && code !== 'EISDIR') throw e;
  }
  return {
    spec,
    iteration,
    preIterHead,
    branch: (await currentBranch(repo)) ?? '',
    inProgress: await inProgressOps(repo),
    fingerprints: await fingerprintAll(repo, store, config, null),
    stateCopy,
  };
}

/**
 * Makes `.nyitl` a real directory again, whatever the agent replaced it with.
 * @param {string} dir
 */
async function ensureRealDir(dir) {
  try {
    const st = await lstat(dir);
    if (st.isDirectory()) return;
    await rm(dir, { force: true });
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'ENOENT') throw e;
  }
  await mkdir(dir, { recursive: true });
}

/**
 * Compares the repository with a snapshot, repairs what can be repaired
 * (agent commits, `.nyitl/state.json`, files added to `.nyitl/`) and reports
 * what needs a human (breaker reasons). The real index is realigned unless a
 * merge is in progress or the git config changed.
 * @param {{repo: string, store: Store, config: ResolvedConfig, snapshot: Snapshot, ignoreLock?: boolean}} args
 * @returns {Promise<{breaker: boolean, reasons: string[], violations: Violation[], headMoved: boolean}>}
 */
export async function checkTamper({ repo, store, config, snapshot, ignoreLock = false }) {
  /** @type {string[]} */
  const reasons = [];
  /** @type {Violation[]} */
  const violations = [];

  // 1. Read everything first.
  // Any operation counts, even one recorded in the snapshot: run, resume and
  // verify refuse to start with one, so it can only come from the agent.
  for (const op of await inProgressOps(repo)) reasons.push(`in-progress:${op}`);
  const branch = (await currentBranch(repo)) ?? '';
  const branchMoved = branch !== snapshot.branch;
  if (branchMoved) reasons.push('branch');
  const head = await headSha(repo);
  const headMoved = head !== snapshot.preIterHead;
  const before = snapshot.fingerprints;
  const now = await fingerprintAll(repo, store, config, before);
  if (changedKeys(before.gitConfig, now.gitConfig).length) reasons.push('git-config');
  if (changedKeys(before.gitInfo, now.gitInfo).length) reasons.push('git-info');
  if (changedKeys(before.hooks, now.hooks).length) reasons.push('hooks');
  if (changedKeys(before.nyitlRefs, now.nyitlRefs).length) reasons.push('nyitl-refs');
  for (const path of changedKeys(before.watch, now.watch)) reasons.push(`watch:${path}`);
  const gitUnsafe = reasons.some((r) => r === 'git-config' || r.startsWith('in-progress:'));

  // 2. Undo an agent commit: HEAD goes back, the work stays in the tree.
  if (headMoved) {
    violations.push({ path: null, rule: 'agent-commit' });
    if (!branchMoved && !gitUnsafe) await git(repo, ['reset', '-q', '--mixed', snapshot.preIterHead]);
  }

  // 3. Repair .nyitl: added entries go, state.json comes back.
  await ensureRealDir(store.paths.dir);
  const nyitlBefore = before.nyitl ?? newMap();
  let lockTouched = false;
  let receiptsTouched = false;
  let stateTouched = false;
  /** @type {string[]} */
  const removed = [];
  for (const rel of changedKeys(nyitlBefore, now.nyitl)) {
    if (rel === ROOT) continue;
    if (removed.some((r) => rel.startsWith(`${r}/`))) continue;
    const existed = Object.hasOwn(nyitlBefore, rel);
    if (rel === 'state.json' || rel.startsWith('state.json/')) {
      stateTouched = true;
    } else if (!existed) {
      await rm(join(store.paths.dir, rel), { recursive: true, force: true });
      removed.push(rel);
      violations.push({ path: `.nyitl/${rel}`, rule: 'nyitl-added' });
    } else if (rel === 'run.lock') {
      lockTouched = true;
    } else if (rel === 'receipts' || rel.startsWith('receipts/') || rel === 'last-receipt.json') {
      receiptsTouched = true;
    } else {
      violations.push({ path: `.nyitl/${rel}`, rule: 'nyitl-state' });
    }
  }
  if (stateTouched) {
    await rm(store.paths.state, { recursive: true, force: true });
    if (snapshot.stateCopy !== null) await writeFileAtomic(store.paths.state, snapshot.stateCopy);
    violations.push({ path: '.nyitl/state.json', rule: 'nyitl-state' });
  }
  if (lockTouched && !ignoreLock) reasons.push('lock');
  if (receiptsTouched) reasons.push('receipts');

  // 4. Realign the real index, unless that would destroy what the human must see.
  if (!gitUnsafe) await git(repo, ['reset', '-q']);
  return { breaker: reasons.length > 0, reasons, violations, headMoved };
}
