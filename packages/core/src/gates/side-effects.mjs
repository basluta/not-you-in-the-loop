// The verify side-effect check (design §5.5 step 6.5). Code run by `verify` is
// agent code, so after it the engine checks tamper, the locked files and the
// tree against the post-Scope tree again, restoring what is out of scope.
import { constants } from 'node:fs';
import { lstat, readlink, access } from 'node:fs/promises';
import { join } from 'node:path';
import { matchAny } from '../glob.mjs';
import { git, treeDiff, worktreeTree } from '../git.mjs';
import { checkTamper } from '../tamper.mjs';
import { scopeViolations, restorePaths, isCaseInsensitive, describeViolations } from './scope.mjs';

/** @typedef {import('../types.mjs').IndexedSpec} IndexedSpec */
/** @typedef {import('../types.mjs').ResolvedConfig} ResolvedConfig */
/** @typedef {import('../types.mjs').Violation} Violation */
/** @typedef {import('../types.mjs').GateResult} GateResult */
/** @typedef {import('../types.mjs').Snapshot} Snapshot */
/** @typedef {import('../state-store.mjs').Store} Store */

/**
 * Locked files that differ from HEAD: deleted, replaced by another kind of
 * entry (directory, FIFO, symlink), unreadable, or with other content. Regular
 * files are hashed the way git compares them (with the repository's filters),
 * and never opened unless they are readable regular files.
 * @param {string} repo
 * @param {string[]} locked
 * @returns {Promise<string[]>}
 */
async function modifiedLockedFiles(repo, locked) {
  if (locked.length === 0) return [];
  const ci = { caseInsensitive: await isCaseInsensitive(repo) };
  const listed = await git(repo, ['ls-tree', '-r', '-z', 'HEAD']);
  /** @type {string[]} */
  const out = [];
  /** @type {{path: string, oid: string}[]} */
  const toHash = [];
  for (const record of listed.stdout.split('\0').filter(Boolean)) {
    const tab = record.indexOf('\t');
    const [mode, type, oid] = record.slice(0, tab).split(' ');
    const path = record.slice(tab + 1);
    if (type !== 'blob' || !matchAny(locked, path, ci)) continue;
    const abs = join(repo, path);
    let st;
    try {
      st = await lstat(abs);
    } catch {
      out.push(path);
      continue;
    }
    if (mode === '120000') {
      const target = (await git(repo, ['cat-file', 'blob', oid])).stdout;
      if (!st.isSymbolicLink() || (await readlink(abs)) !== target) out.push(path);
      continue;
    }
    if (!st.isFile()) {
      out.push(path);
      continue;
    }
    try {
      await access(abs, constants.R_OK);
    } catch {
      out.push(path);
      continue;
    }
    toHash.push({ path, oid });
  }
  for (let i = 0; i < toHash.length; i += 200) {
    const chunk = toHash.slice(i, i + 200);
    const hashed = await git(repo, ['hash-object', '--', ...chunk.map((e) => e.path)]);
    const oids = hashed.stdout.split('\n').filter(Boolean);
    chunk.forEach((e, j) => {
      if (oids[j] !== e.oid) out.push(e.path);
    });
  }
  return out.sort();
}

/**
 * @param {{repo: string, store: Store, config: ResolvedConfig, spec: IndexedSpec, goalPath: string, snapshot: Snapshot, postScopeTree: string}} args
 * @returns {Promise<{result: GateResult, violations: Violation[], breaker: boolean, breakerReasons: string[]}>}
 */
export async function runSideEffectsGate({ repo, store, config, spec, goalPath, snapshot, postScopeTree }) {
  const name = 'verify-side-effects';
  const tamper = await checkTamper({ repo, store, config, snapshot });
  /** @type {Violation[]} */
  const violations = tamper.violations.map((v) => (v.rule === 'agent-commit' ? { path: v.path, rule: 'verify-commit' } : v));
  if (tamper.breaker) {
    return {
      result: { name, status: 'fail', details: `tampering during verify: ${tamper.reasons.join(', ')}` },
      violations,
      breaker: true,
      breakerReasons: tamper.reasons,
    };
  }
  await git(repo, ['reset', '-q']);

  const ci = await isCaseInsensitive(repo);
  const lockedChanged = await modifiedLockedFiles(repo, spec.parsed.frontmatter.scope.locked);
  for (const path of lockedChanged) violations.push({ path, rule: 'locked-modified' });
  // Locked files go back first, so whatever replaced them cannot disturb the tree scan.
  await restorePaths(repo, lockedChanged);

  const changed = await treeDiff(repo, postScopeTree, await worktreeTree(repo, store.paths.tmp));
  const scope = await scopeViolations({ repo, spec, config, goalPath, changedFiles: changed });
  const fold = (/** @type {string} */ p) => (ci ? p.toLowerCase() : p);
  const changedLocked = new Set(lockedChanged.map(fold));
  for (const v of scope.violations) {
    if (!(v.rule === 'locked' && changedLocked.has(fold(/** @type {string} */ (v.path))))) violations.push(v);
  }
  await restorePaths(repo, scope.restore);

  const failed = violations.length > 0;
  return {
    result: {
      name,
      status: failed ? 'fail' : 'pass',
      details: failed ? `verify changed what it must not: ${describeViolations(violations)}` : 'verify left no out-of-scope changes',
    },
    violations,
    breaker: false,
    breakerReasons: [],
  };
}
