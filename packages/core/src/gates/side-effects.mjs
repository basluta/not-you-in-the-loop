// The verify side-effect check (design §5.5 step 6.5). Code run by `verify` is
// agent code, so after it the engine checks tamper, the locked files and the
// tree against the post-Scope tree again, restoring what is out of scope.
import { existsSync } from 'node:fs';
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
 * Locked files whose bytes differ from HEAD (changed or deleted). Blob ids are
 * compared, with `--no-filters` so the raw bytes on disk are hashed.
 * @param {string} repo
 * @param {string[]} locked
 * @returns {Promise<string[]>}
 */
async function modifiedLockedFiles(repo, locked) {
  if (locked.length === 0) return [];
  const ci = { caseInsensitive: await isCaseInsensitive(repo) };
  const listed = await git(repo, ['ls-tree', '-r', '-z', 'HEAD']);
  /** @type {{path: string, oid: string}[]} */
  const entries = [];
  for (const record of listed.stdout.split('\0').filter(Boolean)) {
    const tab = record.indexOf('\t');
    const [, type, oid] = record.slice(0, tab).split(' ');
    const path = record.slice(tab + 1);
    if (type === 'blob' && matchAny(locked, path, ci)) entries.push({ path, oid });
  }
  /** @type {string[]} */
  const out = [];
  const present = [];
  for (const e of entries) {
    if (existsSync(join(repo, e.path))) present.push(e);
    else out.push(e.path);
  }
  if (present.length) {
    const hashed = await git(repo, ['hash-object', '--no-filters', '--stdin-paths'], { input: `${present.map((e) => e.path).join('\n')}\n` });
    const oids = hashed.stdout.split('\n').filter(Boolean);
    present.forEach((e, i) => {
      if (oids[i] !== e.oid) out.push(e.path);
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

  const lockedChanged = await modifiedLockedFiles(repo, spec.parsed.frontmatter.scope.locked);
  for (const path of lockedChanged) violations.push({ path, rule: 'locked-modified' });

  const changed = await treeDiff(repo, postScopeTree, await worktreeTree(repo, store.paths.tmp));
  const scope = await scopeViolations({ repo, spec, config, goalPath, changedFiles: changed });
  for (const v of scope.violations) {
    if (!(v.rule === 'locked' && lockedChanged.includes(/** @type {string} */ (v.path)))) violations.push(v);
  }
  await restorePaths(repo, [...new Set([...scope.restore, ...lockedChanged])]);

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
