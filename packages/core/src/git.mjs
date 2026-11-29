// Git wrapper and repository helpers. Every call adds `-c core.quotepath=false`,
// disables core.fsmonitor (a command the repository config could point at agent
// code) and sets GIT_TERMINAL_PROMPT=0; path lists are read with `-z`.
import { spawn } from 'node:child_process';
import { existsSync, constants } from 'node:fs';
import { mkdir, rm, lstat, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

/** @typedef {import('./types.mjs').ChangedFile} ChangedFile */

export class GitError extends Error {
  /**
   * @param {string} message
   * @param {number|null} code
   * @param {string} stderr
   */
  constructor(message, code, stderr) {
    super(message);
    this.name = 'GitError';
    /** @type {number|null} */
    this.code = code;
    /** @type {string} */
    this.stderr = stderr;
  }
}

/** Unset for every git call; callers that need one (the temp index) pass it in `opts.env`. */
const INHERITED_GIT_VARS = {
  GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined, GIT_COMMON_DIR: undefined,
  GIT_OBJECT_DIRECTORY: undefined, GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined, GIT_PREFIX: undefined,
};

/**
 * @param {string} repoRoot
 * @param {string[]} args
 * @param {{env?: Record<string, string|undefined>, input?: string, allowFail?: boolean}} [opts]
 * @returns {Promise<{code: number, stdout: string, stderr: string}>}
 */
export function git(repoRoot, args, opts = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('git', ['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', ...args], {
      cwd: repoRoot,
      // Repository and index variables inherited from an enclosing hook would
      // point git elsewhere; LANGUAGE keeps the messages matched below in English.
      env: { ...process.env, ...INHERITED_GIT_VARS, ...opts.env, GIT_TERMINAL_PROMPT: '0', LANGUAGE: 'C' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    /** @type {Buffer[]} */
    const out = [];
    /** @type {Buffer[]} */
    const err = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.stdin.on('error', () => {});
    child.stdin.end(opts.input ?? '');
    child.once('error', (e) => reject(new GitError(`cannot run git: ${e.message}`, null, '')));
    child.once('close', (code) => {
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      const exit = code ?? 1;
      if (exit !== 0 && !opts.allowFail) {
        reject(new GitError(`git ${args.join(' ')} failed (exit ${exit}): ${stderr.trim()}`, exit, stderr));
      } else resolvePromise({ code: exit, stdout, stderr });
    });
  });
}

/** @param {string} s */
const firstLine = (s) => s.replace(/\r?\n[\s\S]*$/, '');

/**
 * The repository root containing `cwd`, or null outside a repository.
 * @param {string} cwd
 * @returns {Promise<string|null>}
 */
export async function repoRootOf(cwd) {
  try {
    const r = await git(cwd, ['rev-parse', '--show-toplevel'], { allowFail: true });
    return r.code === 0 ? firstLine(r.stdout) : null;
  } catch {
    return null;
  }
}

/**
 * @param {string} repo
 * @returns {Promise<string|null>} null when the repository has no commits
 */
export async function headSha(repo) {
  const r = await git(repo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { allowFail: true });
  return r.code === 0 ? firstLine(r.stdout) : null;
}

/**
 * @param {string} repo
 * @returns {Promise<string|null>} null when HEAD is detached
 */
export async function currentBranch(repo) {
  const r = await git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFail: true });
  return r.code === 0 ? firstLine(r.stdout) : null;
}

/**
 * No tracked changes and no untracked, non-ignored files.
 * @param {string} repo
 */
export async function isClean(repo) {
  const r = await git(repo, ['status', '--porcelain', '-z', '--untracked-files=all']);
  return r.stdout === '' && (await caseOnlyRenames(repo)).length === 0;
}

/**
 * Case-only renames that git misses where it compares names without case
 * (`core.ignorecase`, the default on macOS and Windows): a tracked path whose
 * name on disk differs only in case shows up, when names are compared
 * exactly, as an untracked file. Both names must reach the same file: with
 * core.ignorecase on a case-sensitive filesystem (a repository copied from
 * macOS) they can be two files.
 * @param {string} repo
 * @returns {Promise<{from: string, to: string}[]>}
 */
export async function caseOnlyRenames(repo) {
  const folds = await git(repo, ['config', '--bool', 'core.ignorecase'], { allowFail: true });
  if (folds.stdout.trim() !== 'true') return [];
  const others = (await git(repo, ['-c', 'core.ignorecase=false', 'ls-files', '-z', '--others', '--exclude-standard'])).stdout.split('\0').filter(Boolean);
  if (others.length === 0) return [];
  const tracked = new Map((await git(repo, ['ls-files', '-z'])).stdout.split('\0').filter(Boolean).map((p) => [p.toLowerCase(), p]));
  const pairs = others.flatMap((to) => {
    const from = tracked.get(to.toLowerCase());
    return from !== undefined && from !== to ? [{ from, to }] : [];
  });
  /** @param {{from: string, to: string}} pair */
  const sameFile = async ({ from, to }) => {
    const [a, b] = await Promise.all([lstat(join(repo, from)), lstat(join(repo, to))]).catch(() => [null, null]);
    return a !== null && b !== null && a.dev === b.dev && a.ino === b.ino;
  };
  const same = await Promise.all(pairs.map(sameFile));
  return pairs.filter((_, i) => same[i]);
}

/**
 * An absolute path inside the git dir, as `git rev-parse --git-path` resolves
 * it (honouring core.hooksPath for `hooks`).
 * @param {string} repo
 * @param {string} name
 */
export async function gitPath(repo, name) {
  const r = await git(repo, ['rev-parse', '--git-path', name]);
  return resolve(repo, firstLine(r.stdout));
}

const IN_PROGRESS = ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'];

/**
 * The merge, rebase, cherry-pick or revert markers present in the git dir.
 * @param {string} repo
 * @returns {Promise<string[]>}
 */
export async function inProgressOps(repo) {
  /** @type {string[]} */
  const found = [];
  for (const name of IN_PROGRESS) if (existsSync(await gitPath(repo, name))) found.push(name);
  return found;
}

/**
 * Why nothing may start while a merge, rebase, cherry-pick or revert is
 * unfinished: the next commit would conclude it. Null when none is.
 * @param {string} repo
 * @returns {Promise<string|null>}
 */
export async function inProgressProblem(repo) {
  const ops = await inProgressOps(repo);
  return ops.length ? `a git operation is in progress (${ops.join(', ')}): finish or abort it first` : null;
}

/**
 * @param {string} repo
 * @param {string} a
 * @param {string} b
 */
export async function isAncestor(repo, a, b) {
  const r = await git(repo, ['merge-base', '--is-ancestor', a, b], { allowFail: true });
  if (r.code === 0) return true;
  if (r.code === 1) return false;
  throw new GitError(`git merge-base --is-ancestor ${a} ${b} failed: ${r.stderr.trim()}`, r.code, r.stderr);
}

/**
 * @param {string} repo
 * @param {string} rev
 */
export async function treeOf(repo, rev) {
  return firstLine((await git(repo, ['rev-parse', '--verify', `${rev}^{tree}`])).stdout);
}

/**
 * Parses `--name-status -z` output.
 * @param {string} out
 * @returns {ChangedFile[]}
 */
function parseNameStatus(out) {
  const t = out.split('\0');
  /** @type {ChangedFile[]} */
  const files = [];
  for (let i = 0; i < t.length && t[i] !== ''; ) {
    const code = t[i][0];
    if (code === 'R' || code === 'C') {
      files.push({ status: 'R', path: t[i + 2], oldPath: t[i + 1] });
      i += 3;
    } else {
      /** @type {ChangedFile['status']} */
      const status = code === 'A' || code === 'D' || code === 'T' ? code : 'M';
      files.push({ status, path: t[i + 1] });
      i += 2;
    }
  }
  return files;
}

/**
 * Sums `--numstat -z` output; binary files (`-`) count as 0.
 * @param {string} out
 */
function parseNumstat(out) {
  const t = out.split('\0');
  let insertions = 0;
  let deletions = 0;
  for (let i = 0; i < t.length && t[i] !== ''; ) {
    const parts = t[i].split('\t');
    const [ins, del] = parts;
    insertions += ins === '-' ? 0 : Number(ins);
    deletions += del === '-' ? 0 : Number(del);
    // A rename record is `ins\tdel\t\0old\0new\0`: exactly three fields, the last empty.
    // A file name may itself start with a tab, which adds fields.
    i += parts.length === 3 && parts[2] === '' ? 3 : 1;
  }
  return { insertions, deletions };
}

/**
 * True when `rel`, a path read from git's error output, names an entry inside
 * the repository that git really cannot record: an unreadable regular file, a
 * FIFO, a socket or a device, reached through real directories only. git
 * prints an unreadable file's name raw, so a crafted name can forge an error
 * line; nothing else may ever be deleted on its word.
 * @param {string} repo
 * @param {string} rel
 */
async function isUnrecordable(repo, rel) {
  const parts = rel.split('/');
  if (rel.startsWith('/') || parts.some((s) => s === '' || s === '.' || s === '..') || parts[0] === '.git' || parts[0] === '.nyitl') return false;
  try {
    for (let i = 1; i < parts.length; i++) {
      if (!(await lstat(join(repo, ...parts.slice(0, i)))).isDirectory()) return false;
    }
    const st = await lstat(join(repo, rel));
    if (st.isSymbolicLink() || st.isDirectory()) return false;
    if (!st.isFile()) return true;
  } catch {
    return false;
  }
  try {
    await access(join(repo, rel), constants.R_OK);
    return false;
  } catch {
    return true;
  }
}

/**
 * Runs `fn` with a fresh temporary index holding HEAD plus every working-tree
 * change (`add -A`), so the real index is never touched. Entries git cannot
 * record (FIFOs, sockets or devices in place of tracked files, unreadable
 * files) would make `add -A` fail: they are deleted and reported in
 * `removedSpecial`, so an agent cannot stop the harness with one.
 * @template T
 * @param {string} repo
 * @param {string} tmpDir
 * @param {(env: Record<string, string>, removedSpecial: string[]) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withWorktreeIndex(repo, tmpDir, fn) {
  const dir = resolve(tmpDir);
  await mkdir(dir, { recursive: true });
  const index = join(dir, `index-${randomBytes(6).toString('hex')}`);
  const env = { GIT_INDEX_FILE: index };
  /** @type {string[]} */
  const removedSpecial = [];
  try {
    await git(repo, ['read-tree', 'HEAD'], { env });
    for (;;) {
      // Case-only renames stay visible on case-insensitive filesystems.
      const added = await git(repo, ['-c', 'core.ignorecase=false', 'add', '-A'], { env, allowFail: true });
      if (added.code === 0) break;
      const special = [
        ...[...added.stderr.matchAll(/^error: (.+): can only add regular files, symbolic links or git-directories$/gm)].map((m) => m[1]),
        ...[...added.stderr.matchAll(/^error: unable to index file '(.+)'$/gm)].map((m) => m[1]),
      ];
      // git may report one entry per attempt; keep going while each attempt removes a new one.
      /** @type {string[]} */
      const fresh = [];
      for (const p of special) if (!removedSpecial.includes(p) && (await isUnrecordable(repo, p))) fresh.push(p);
      if (fresh.length === 0) throw new GitError(`git add -A failed (exit ${added.code}): ${added.stderr.trim()}`, added.code, added.stderr);
      for (const p of fresh) {
        await rm(join(repo, p), { force: true });
        removedSpecial.push(p);
      }
    }
    return await fn(env, removedSpecial);
  } finally {
    await rm(index, { force: true });
    await rm(`${index}.lock`, { force: true });
  }
}

/**
 * The working tree's changes against HEAD, computed with a temporary index.
 * @param {string} repo
 * @param {string} tmpDir
 * @returns {Promise<{files: ChangedFile[], insertions: number, deletions: number, treeHash: string, removedSpecial: string[]}>}
 */
export function tempIndexDiff(repo, tmpDir) {
  return withWorktreeIndex(repo, tmpDir, async (env, removedSpecial) => {
    const names = await git(repo, ['diff', '--cached', '-z', '--name-status', '-M', 'HEAD'], { env });
    const stats = await git(repo, ['diff', '--cached', '-z', '--numstat', '-M', 'HEAD'], { env });
    const tree = await git(repo, ['write-tree'], { env });
    return { files: parseNameStatus(names.stdout), ...parseNumstat(stats.stdout), treeHash: firstLine(tree.stdout), removedSpecial };
  });
}

/**
 * The tree object of the working tree as it is now (tracked and untracked, non-ignored files).
 * @param {string} repo
 * @param {string} tmpDir
 */
export function worktreeTree(repo, tmpDir) {
  return withWorktreeIndex(repo, tmpDir, async (env) => firstLine((await git(repo, ['write-tree'], { env })).stdout));
}

/**
 * Like `worktreeTree`, also reporting the entries git could not record and
 * that were deleted to compute the tree.
 * @param {string} repo
 * @param {string} tmpDir
 * @returns {Promise<{tree: string, removedSpecial: string[]}>}
 */
export function worktreeScan(repo, tmpDir) {
  return withWorktreeIndex(repo, tmpDir, async (env, removedSpecial) => ({ tree: firstLine((await git(repo, ['write-tree'], { env })).stdout), removedSpecial }));
}

/**
 * @param {string} repo
 * @param {string} treeA
 * @param {string} treeB
 * @returns {Promise<ChangedFile[]>}
 */
export async function treeDiff(repo, treeA, treeB) {
  const r = await git(repo, ['diff-tree', '-r', '-z', '--name-status', '-M', treeA, treeB]);
  return parseNameStatus(r.stdout);
}

/**
 * The patch from `baseSha` to the working tree, untracked files and earlier
 * commits since `baseSha` included.
 * @param {string} repo
 * @param {string} baseSha
 * @param {string} tmpDir
 */
export function fullDiff(repo, baseSha, tmpDir) {
  // A plain unified patch, whatever the user's diff configuration says.
  const args = [
    '-c', 'color.ui=false', '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false',
    'diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-color', baseSha,
  ];
  return withWorktreeIndex(repo, tmpDir, async (env) => (await git(repo, args, { env: { ...env, GIT_EXTERNAL_DIFF: undefined } })).stdout);
}

/**
 * Stages everything and commits it unsigned and without hooks. Returns the new
 * commit, or null when nothing changed.
 * @param {string} repo
 * @param {{message: string, trailers: Record<string, string>}} args
 * @returns {Promise<string|null>}
 */
export async function checkpointCommit(repo, { message, trailers }) {
  await git(repo, ['add', '-A']);
  // `add -A` keeps the old case of a case-only rename: swap the index entries
  // by hand. `-f`: the file was tracked, even if an ignore rule names it now.
  const renames = await caseOnlyRenames(repo);
  if (renames.length) {
    await git(repo, ['--literal-pathspecs', 'rm', '--cached', '-q', '--', ...renames.map((r) => r.from)]);
    await git(repo, ['--literal-pathspecs', 'add', '-f', '--', ...renames.map((r) => r.to)]);
  }
  const staged = await git(repo, ['diff', '--cached', '--quiet'], { allowFail: true });
  if (staged.code === 0) return null;
  if (staged.code !== 1) throw new GitError(`git diff --cached --quiet failed: ${staged.stderr.trim()}`, staged.code, staged.stderr);
  const lines = Object.entries(trailers).map(([k, v]) => `${k}: ${v}`);
  const text = lines.length ? `${message}\n\n${lines.join('\n')}\n` : `${message}\n`;
  // --no-verify skips pre-commit and commit-msg only; the empty hooks path skips the rest.
  await git(repo, ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '--no-verify', '-q', '--cleanup=verbatim', '-F', '-'], { input: text });
  return /** @type {string} */ (await headSha(repo));
}

/**
 * @param {string} repo
 * @param {string} ref
 * @param {string} sha
 */
export async function updateRef(repo, ref, sha) {
  await git(repo, ['update-ref', ref, sha]);
}

/**
 * The trailers of a commit, by key.
 * @param {string} repo
 * @param {string} sha
 * @returns {Promise<Record<string, string[]>>}
 */
export async function commitTrailers(repo, sha) {
  const r = await git(repo, ['log', '-1', '--format=%(trailers:only,unfold)', sha]);
  /** @type {Record<string, string[]>} */
  const out = Object.create(null);
  for (const line of r.stdout.split(/\r?\n/)) {
    const m = /^([^:\s]+):\s?(.*?)\r?$/.exec(line);
    if (m) (out[m[1]] ??= []).push(m[2]);
  }
  // Collected without a prototype (a trailer named toString must not clash), returned as plain data.
  return { ...out };
}

/**
 * Commits in `base..head`, newest first.
 * @param {string} repo
 * @param {string} base
 * @param {string} head
 * @returns {Promise<string[]>}
 */
export async function commitsBetween(repo, base, head) {
  const r = await git(repo, ['rev-list', `${base}..${head}`]);
  return r.stdout.split('\n').filter(Boolean);
}

/**
 * Runs a project hook explicitly; a missing hook is a success.
 * @param {string} repo
 * @param {string} hook
 * @param {string[]} [args]
 * @returns {Promise<{code: number, output: string}>}
 */
export async function hookRun(repo, hook, args = []) {
  const r = await git(repo, ['hook', 'run', '--ignore-missing', hook, ...(args.length ? ['--', ...args] : [])], { allowFail: true });
  return { code: r.code, output: `${r.stdout}${r.stderr}` };
}

/**
 * `Name <email>` from git config, or null when no identity is configured.
 * `user.useConfigOnly` rejects an identity guessed from the account name and hostname.
 * @param {string} repo
 * @returns {Promise<string|null>}
 */
export async function authorIdent(repo) {
  const r = await git(repo, ['-c', 'user.useConfigOnly=true', 'var', 'GIT_AUTHOR_IDENT'], { allowFail: true });
  if (r.code !== 0) return null;
  return firstLine(r.stdout).replace(/\s+\d+\s+[+-]\d{4}$/, '');
}
