// The Scope gate (design §5.5 step 6.1): every changed path must be inside
// scope.allow and outside the global deny, locked and deny lists; violating
// paths are restored.
import { rm, rmdir, lstat } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { matchAny } from '../glob.mjs';
import { globalDeny } from '../config.mjs';
import { git, worktreeTree } from '../git.mjs';

/** @typedef {import('../types.mjs').IndexedSpec} IndexedSpec */
/** @typedef {import('../types.mjs').ResolvedConfig} ResolvedConfig */
/** @typedef {import('../types.mjs').ChangedFile} ChangedFile */
/** @typedef {import('../types.mjs').Violation} Violation */
/** @typedef {import('../types.mjs').GateResult} GateResult */
/** @typedef {import('../state-store.mjs').Store} Store */

/**
 * @param {string} repo
 * @returns {Promise<boolean>}
 */
export async function isCaseInsensitive(repo) {
  const r = await git(repo, ['config', '--bool', 'core.ignorecase'], { allowFail: true });
  return r.stdout.trim() === 'true';
}

/**
 * Runs a git command over a NUL-separated pathspec list on stdin, so any
 * number of paths with any characters is safe.
 * @param {string} repo
 * @param {string[]} args
 * @param {string[]} paths
 */
async function gitWithPaths(repo, args, paths) {
  if (paths.length === 0) return;
  await git(repo, ['--literal-pathspecs', ...args, '--pathspec-from-file=-', '--pathspec-file-nul'], { input: `${paths.join('\0')}\0` });
}

/**
 * Refuses a path that is not a repository file: empty, absolute, climbing
 * out with `..`, or inside `.git`.
 * @param {string} repo
 * @param {string} p
 */
function checkRepoPath(repo, p) {
  const root = resolve(repo);
  const abs = resolve(root, p);
  const segments = p.split('/');
  const inside = abs.startsWith(`${root}${sep}`);
  if (!p || p.startsWith('/') || segments.includes('..') || segments[0] === '.git' || !inside || abs === join(root, '.git')) {
    throw new Error(`cannot restore ${JSON.stringify(p)}: not a file inside the repository`);
  }
}

/**
 * Makes every ancestor directory of `rel` a real directory or absent: an
 * ancestor that is a symbolic link or a file is removed itself (a link is
 * unlinked, never followed), so no later `rm` or restore of `rel` can reach
 * outside the repository or stop on ENOTDIR.
 * @param {string} repo
 * @param {string} rel
 */
async function clearAncestors(repo, rel) {
  const parts = rel.split('/');
  for (let i = 1; i < parts.length; i++) {
    const ancestor = join(repo, ...parts.slice(0, i));
    let st;
    try {
      st = await lstat(ancestor);
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return;
      throw e;
    }
    if (st.isDirectory()) continue;
    await rm(ancestor, { force: true });
    return;
  }
}

/**
 * Removes the directories left empty by deleted files, up to the repository root.
 * @param {string} repo
 * @param {string} rel
 */
async function pruneEmptyParents(repo, rel) {
  for (let dir = dirname(rel); dir !== '.' && dir !== ''; dir = dirname(dir)) {
    try {
      await rmdir(join(repo, dir));
    } catch {
      return;
    }
  }
}

/**
 * Puts `paths` back as they are in `source` (default HEAD): paths absent from
 * `source` are deleted first, then the others are restored. Deleting first
 * keeps case-only renames safe on case-insensitive filesystems. Only a HEAD
 * restore touches the index.
 * @param {string} repo
 * @param {string[]} paths
 * @param {{source?: string}} [opts]
 */
export async function restorePaths(repo, paths, opts = {}) {
  if (paths.length === 0) return;
  for (const p of paths) checkRepoPath(repo, p);
  const source = opts.source ?? 'HEAD';
  const toHead = source === 'HEAD';
  const listed = await git(repo, ['ls-tree', '-r', '-z', '--name-only', source]);
  const inSource = new Set(listed.stdout.split('\0').filter(Boolean));
  /** @type {Map<string, string>} */
  const folded = new Map();
  if (await isCaseInsensitive(repo)) for (const p of inSource) folded.set(p.toLowerCase(), p);

  /** @type {string[]} */
  const toDelete = [];
  /** @type {Set<string>} */
  const toRestore = new Set();
  for (const p of new Set(paths)) {
    await clearAncestors(repo, p);
    if (inSource.has(p)) {
      // Whatever sits there now (an unreadable file, a directory, a FIFO, a
      // symlink) goes first; the restore writes it again from the source.
      await rm(join(repo, p), { recursive: true, force: true });
      toRestore.add(p);
    }
    else {
      toDelete.push(p);
      const original = folded.get(p.toLowerCase());
      if (original !== undefined) toRestore.add(original);
    }
  }
  // Exact index entries only: a pathspec would also match a directory prefix
  // and unstage every allowed file under it.
  if (toHead && toDelete.length) await git(repo, ['update-index', '--force-remove', '-z', '--stdin'], { input: `${toDelete.join('\0')}\0` });
  for (const p of toDelete) {
    await clearAncestors(repo, p);
    await rm(join(repo, p), { recursive: true, force: true });
    await pruneEmptyParents(repo, p);
  }
  for (const p of toRestore) await clearAncestors(repo, p);
  await gitWithPaths(repo, ['restore', `--source=${source}`, ...(toHead ? ['--staged'] : []), '--worktree'], [...toRestore]);
}

/**
 * Classifies changed files with the scope rules (global deny, locked, deny,
 * then outside allow; the first match names the violation). Both sides of a
 * violating rename are listed for restore; only violating sides are reported.
 * @param {{repo: string, spec: IndexedSpec, config: ResolvedConfig, goalPath: string, changedFiles: ChangedFile[]}} args
 * @returns {Promise<{violations: Violation[], restore: string[]}>}
 */
export async function scopeViolations({ repo, spec, config, goalPath, changedFiles }) {
  const ci = { caseInsensitive: await isCaseInsensitive(repo) };
  const scope = spec.parsed.frontmatter.scope;
  /** @type {[Violation['rule'], string[]][]} */
  const rules = [
    ['global-deny', globalDeny({ config, goalPath, spec })],
    ['locked', scope.locked],
    ['deny', scope.deny],
  ];
  /** @param {string} path @returns {Violation['rule']|null} */
  const ruleFor = (path) => {
    for (const [rule, patterns] of rules) if (matchAny(patterns, path, ci)) return rule;
    return matchAny(scope.allow, path, ci) ? null : 'outside-allow';
  };
  /** @type {Violation[]} */
  const violations = [];
  /** @type {Set<string>} */
  const restore = new Set();
  for (const f of changedFiles) {
    const sides = f.oldPath ? [f.oldPath, f.path] : [f.path];
    let violated = false;
    for (const p of sides) {
      const rule = ruleFor(p);
      if (rule) {
        violations.push({ path: p, rule });
        violated = true;
      }
    }
    if (violated) for (const p of sides) restore.add(p);
  }
  return { violations, restore: [...restore] };
}

/**
 * @param {Violation[]} violations
 */
export const describeViolations = (violations) => violations.map((v) => `${v.path ?? '(repository)'} [${v.rule}]`).join(', ');

/**
 * @param {{repo: string, store: Store, spec: IndexedSpec, config: ResolvedConfig, goalPath: string, changedFiles: ChangedFile[], extraViolations: Violation[]}} args
 * @returns {Promise<{result: GateResult, violations: Violation[], restored: string[], postScopeTree: string}>}
 */
export async function runScopeGate({ repo, store, spec, config, goalPath, changedFiles, extraViolations }) {
  const own = await scopeViolations({ repo, spec, config, goalPath, changedFiles });
  await restorePaths(repo, own.restore);
  const postScopeTree = await worktreeTree(repo, store.paths.tmp);
  const violations = [...extraViolations, ...own.violations];
  const failed = violations.length > 0;
  return {
    result: {
      name: 'scope',
      status: failed ? 'fail' : 'pass',
      details: failed ? `${violations.length} violation(s): ${describeViolations(violations)}` : 'every change is inside scope',
    },
    violations,
    restored: own.restore,
    postScopeTree,
  };
}
