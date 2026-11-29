import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile, chmod, readdir, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeRepo, TEST_USER, TEST_EMAIL } from '../../helpers/repo.mjs';
import {
  git, repoRootOf, headSha, currentBranch, isClean, inProgressOps, gitPath, isAncestor, treeOf,
  tempIndexDiff, worktreeTree, treeDiff, fullDiff, checkpointCommit, updateRef, commitTrailers, commitsBetween,
  hookRun, authorIdent, GitError,
} from '../../../packages/core/src/git.mjs';

/** @param {import('../../helpers/repo.mjs').TestRepo} repo */
const tmp = (repo) => join(repo.dir, '.nyitl', 'tmp');

/** @param {import('../../../packages/core/src/types.mjs').ChangedFile[]} files */
const byPath = (files) => [...files].sort((a, b) => (a.path < b.path ? -1 : 1));

/**
 * @param {import('../../helpers/repo.mjs').TestRepo} repo
 * @param {string} name
 * @param {string} body
 */
async function installHook(repo, name, body) {
  const file = join(repo.dir, '.git', 'hooks', name);
  await writeFile(file, `#!/bin/sh\n${body}\n`);
  await chmod(file, 0o755);
}

test('temp-index diff sees added, modified, deleted, renamed and untracked files without touching the real index', async () => {
  const repo = await makeRepo({
    files: { 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'same content for rename detection\n', 'dir with space/ü.mjs': 'export {};\n' },
  });
  try {
    await repo.write('a.txt', 'a changed\n');
    await rm(join(repo.dir, 'b.txt'));
    await repo.git('mv', 'c.txt', 'd.txt');
    await repo.git('reset', '-q');
    await repo.write('dir with space/ü.mjs', 'export const x = 1;\n');
    await repo.write('e.txt', 'new\n');
    const d = await tempIndexDiff(repo.dir, tmp(repo));
    assert.deepEqual(byPath(d.files), [
      { status: 'M', path: 'a.txt' },
      { status: 'D', path: 'b.txt' },
      { status: 'R', path: 'd.txt', oldPath: 'c.txt' },
      { status: 'M', path: 'dir with space/ü.mjs' },
      { status: 'A', path: 'e.txt' },
    ]);
    assert.equal(d.insertions, 3);
    assert.equal(d.deletions, 3);
    assert.equal(await repo.git('diff', '--cached', '--name-only'), '');
    assert.equal(d.treeHash, await worktreeTree(repo.dir, tmp(repo)));
    assert.deepEqual(byPath(await treeDiff(repo.dir, await treeOf(repo.dir, 'HEAD'), d.treeHash)), byPath(d.files));
    const clean = await tempIndexDiff(repo.dir, tmp(repo));
    assert.equal(clean.treeHash, d.treeHash);
  } finally {
    await repo.cleanup();
  }
});

test('numstat parsing handles binary files and renames', async () => {
  const lines = Array.from({ length: 10 }, (_, i) => `line ${i}`).join('\n') + '\n';
  const repo = await makeRepo({ files: { 'r.txt': lines } });
  try {
    await rm(join(repo.dir, 'r.txt'));
    await repo.write('r2.txt', lines.replace('line 5', 'line five'));
    await repo.write('bin.dat', Buffer.from([0, 1, 2, 0, 255]));
    await repo.write('n.txt', 'one\ntwo\n');
    const d = await tempIndexDiff(repo.dir, tmp(repo));
    assert.deepEqual(byPath(d.files), [
      { status: 'A', path: 'bin.dat' },
      { status: 'A', path: 'n.txt' },
      { status: 'R', path: 'r2.txt', oldPath: 'r.txt' },
    ]);
    assert.equal(d.insertions, 3);
    assert.equal(d.deletions, 1);
  } finally {
    await repo.cleanup();
  }
});

test('fullDiff covers earlier commits since base and untracked files', async () => {
  const repo = await makeRepo({ files: { 'a.txt': 'a\n' } });
  try {
    const base = /** @type {string} */ (await headSha(repo.dir));
    await repo.write('a.txt', 'a committed\n');
    await repo.git('commit', '-qam', 'chore: checkpoint');
    await repo.write('new.txt', 'untracked\n');
    const patch = await fullDiff(repo.dir, base, tmp(repo));
    assert.match(patch, /\+a committed/);
    assert.match(patch, /\+\+\+ b\/new\.txt/);
    assert.equal(await repo.git('status', '--porcelain'), '?? new.txt');
  } finally {
    await repo.cleanup();
  }
});

test('repoRootOf resolves from a subdirectory', async () => {
  const repo = await makeRepo();
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-norepo-')));
  try {
    await mkdir(join(repo.dir, 'sub', 'deeper'), { recursive: true });
    assert.equal(await repoRootOf(join(repo.dir, 'sub', 'deeper')), repo.dir);
    assert.equal(await repoRootOf(outside), null);
  } finally {
    await repo.cleanup();
    await rm(outside, { recursive: true, force: true });
  }
});

test('headSha is null without commits; currentBranch is null when detached', async () => {
  const empty = await makeRepo({ commit: false });
  const repo = await makeRepo();
  try {
    assert.equal(await headSha(empty.dir), null);
    assert.equal(await currentBranch(repo.dir), 'main');
    const sha = /** @type {string} */ (await headSha(repo.dir));
    assert.match(sha, /^[0-9a-f]{40}$/);
    await repo.git('checkout', '-q', '--detach');
    assert.equal(await currentBranch(repo.dir), null);
    assert.equal(await treeOf(repo.dir, 'HEAD'), await repo.git('rev-parse', 'HEAD^{tree}'));
  } finally {
    await empty.cleanup();
    await repo.cleanup();
  }
});

test('isClean, isAncestor and gitPath', async () => {
  const repo = await makeRepo({ files: { 'a.txt': 'a\n' } });
  try {
    assert.equal(await isClean(repo.dir), true);
    await repo.write('.nyitl/state.json', '{}');
    assert.equal(await isClean(repo.dir), true, 'ignored files do not count');
    await repo.write('u/new.txt', 'x');
    assert.equal(await isClean(repo.dir), false);
    await rm(join(repo.dir, 'u'), { recursive: true });
    const first = /** @type {string} */ (await headSha(repo.dir));
    await repo.write('a.txt', 'b\n');
    await repo.git('commit', '-qam', 'chore: second');
    const second = /** @type {string} */ (await headSha(repo.dir));
    assert.equal(await isAncestor(repo.dir, first, second), true);
    assert.equal(await isAncestor(repo.dir, second, first), false);
    assert.equal(await gitPath(repo.dir, 'hooks'), join(repo.dir, '.git', 'hooks'));
    await repo.git('config', 'core.hooksPath', '.githooks');
    assert.equal(await gitPath(repo.dir, 'hooks'), join(repo.dir, '.githooks'));
  } finally {
    await repo.cleanup();
  }
});

test('inProgressOps reports MERGE_HEAD', async () => {
  const repo = await makeRepo();
  try {
    assert.deepEqual(await inProgressOps(repo.dir), []);
    await writeFile(join(repo.dir, '.git', 'MERGE_HEAD'), `${await headSha(repo.dir)}\n`);
    await mkdir(join(repo.dir, '.git', 'rebase-merge'));
    assert.deepEqual(await inProgressOps(repo.dir), ['MERGE_HEAD', 'rebase-merge']);
  } finally {
    await repo.cleanup();
  }
});

test('checkpointCommit skips a failing pre-commit hook, writes trailers and returns null when nothing changed', async () => {
  const repo = await makeRepo({ files: { 'a.txt': 'a\n' } });
  try {
    await installHook(repo, 'pre-commit', 'exit 1');
    await installHook(repo, 'commit-msg', 'exit 1');
    const base = /** @type {string} */ (await headSha(repo.dir));
    await repo.write('a.txt', 'changed\n');
    await repo.write('new file.txt', 'x\n');
    const sha = await checkpointCommit(repo.dir, {
      message: 'chore(nyitl): checkpoint SPEC-001 iter 1 fail [test]',
      trailers: { 'Nyitl-Spec': 'SPEC-001', 'Nyitl-Iteration': '1', 'Nyitl-Checkpoint': 'agent' },
    });
    assert.ok(sha);
    assert.equal(await repo.git('log', '-1', '--format=%s'), 'chore(nyitl): checkpoint SPEC-001 iter 1 fail [test]');
    assert.deepEqual(await commitTrailers(repo.dir, sha), { 'Nyitl-Spec': ['SPEC-001'], 'Nyitl-Iteration': ['1'], 'Nyitl-Checkpoint': ['agent'] });
    assert.equal(await isClean(repo.dir), true);
    assert.deepEqual(await commitsBetween(repo.dir, base, sha), [sha]);
    await updateRef(repo.dir, 'refs/nyitl/checkpoints/SPEC-001/iter-1', sha);
    assert.equal(await repo.git('rev-parse', 'refs/nyitl/checkpoints/SPEC-001/iter-1'), sha);
    assert.equal(await checkpointCommit(repo.dir, { message: 'chore(nyitl): checkpoint SPEC-001 iter 2 fail [test]', trailers: {} }), null);
    assert.equal(await headSha(repo.dir), sha);
  } finally {
    await repo.cleanup();
  }
});

test('hookRun reports missing hooks as success and failing hooks with output', async () => {
  const repo = await makeRepo();
  try {
    assert.deepEqual(await hookRun(repo.dir, 'pre-commit'), { code: 0, output: '' });
    await installHook(repo, 'commit-msg', 'echo "nope: $(cat "$1")"; exit 1');
    await writeFile(join(repo.dir, '.nyitl-msg'), 'bad message');
    const r = await hookRun(repo.dir, 'commit-msg', [join(repo.dir, '.nyitl-msg')]);
    assert.equal(r.code, 1);
    assert.match(r.output, /nope: bad message/);
  } finally {
    await repo.cleanup();
  }
});

test('git() throws GitError unless allowFail', async () => {
  const repo = await makeRepo();
  try {
    await assert.rejects(git(repo.dir, ['rev-parse', '--verify', 'no-such-ref']), (/** @type {any} */ e) => e instanceof GitError && e.code !== 0);
    const r = await git(repo.dir, ['rev-parse', '--verify', 'no-such-ref'], { allowFail: true });
    assert.notEqual(r.code, 0);
  } finally {
    await repo.cleanup();
  }
});

test('authorIdent is null without identity', async () => {
  const saved = { ...process.env };
  const bare = await makeRepo({ commit: false });
  const repo = await makeRepo();
  try {
    await bare.git('config', '--unset', 'user.name');
    await bare.git('config', '--unset', 'user.email');
    for (const v of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']) delete process.env[v];
    process.env.GIT_CONFIG_GLOBAL = '/dev/null';
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    assert.equal(await authorIdent(bare.dir), null);
    assert.equal(await authorIdent(repo.dir), `${TEST_USER} <${TEST_EMAIL}>`);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    await bare.cleanup();
    await repo.cleanup();
  }
});

test('checkpoints skip every hook and signing, and commitsBetween is newest first', async () => {
  const repo = await makeRepo({ files: { 'a.txt': 'a\n' } });
  try {
    await installHook(repo, 'prepare-commit-msg', 'exit 1');
    await installHook(repo, 'post-commit', 'touch post-commit-ran');
    await repo.git('config', 'commit.gpgsign', 'true');
    await repo.git('config', 'gpg.program', '/bin/false');
    const base = /** @type {string} */ (await headSha(repo.dir));
    await repo.write('a.txt', 'one\n');
    const first = await checkpointCommit(repo.dir, { message: 'chore(nyitl): checkpoint SPEC-001 iter 1 fail [test]', trailers: { 'Nyitl-Spec': 'SPEC-001' } });
    await repo.write('a.txt', 'two\n');
    const second = await checkpointCommit(repo.dir, { message: 'chore(nyitl): checkpoint SPEC-001 iter 2 fail [test]', trailers: { 'Nyitl-Spec': 'SPEC-001' } });
    assert.ok(first && second);
    assert.equal(await repo.exists('post-commit-ran'), false);
    assert.deepEqual(await commitsBetween(repo.dir, base, second), [second, first]);
  } finally {
    await repo.cleanup();
  }
});

test('fullDiff ignores external diff tools, colors and prefix settings', async () => {
  const repo = await makeRepo({ files: { 'a.txt': 'a\n' } });
  try {
    const base = /** @type {string} */ (await headSha(repo.dir));
    await repo.git('config', 'diff.external', '/bin/false');
    await repo.git('config', 'color.ui', 'always');
    await repo.git('config', 'diff.noprefix', 'true');
    await repo.write('a.txt', 'b\n');
    const patch = await fullDiff(repo.dir, base, tmp(repo));
    assert.match(patch, /^diff --git a\/a\.txt b\/a\.txt$/m);
    assert.doesNotMatch(patch, /\u001b\[/);
  } finally {
    await repo.cleanup();
  }
});

test('diffs report symlink type changes, case-only renames and tab-led names', async () => {
  const repo = await makeRepo({ files: { 'link.txt': 'plain\n', 'README.md': 'r\n' } });
  try {
    const { symlink } = await import('node:fs/promises');
    await rm(join(repo.dir, 'link.txt'));
    await symlink('README.md', join(repo.dir, 'link.txt'));
    await repo.git('mv', 'README.md', 'readme.md');
    await repo.git('reset', '-q');
    await repo.write('\tlead.txt', 'x\n');
    await repo.write('z.txt', 'one\ntwo\n');
    const d = await tempIndexDiff(repo.dir, tmp(repo));
    const paths = d.files.map((f) => `${f.status}:${f.path}`);
    assert.ok(paths.includes('T:link.txt'), paths.join(','));
    assert.ok(d.files.some((f) => f.path === 'readme.md'), 'the new case appears');
    assert.ok(paths.includes('A:\tlead.txt'), paths.join(','));
    // link.txt +1, \tlead.txt +1, z.txt +2; the case-only rename adds one more
    // line where the filesystem folds case (an add) and none where it does not (R100).
    const folds = (await repo.git('config', '--bool', 'core.ignorecase').catch(() => 'false')) === 'true';
    assert.equal(d.insertions, folds ? 5 : 4);
  } finally {
    await repo.cleanup();
  }
});

test('where git folds case, isClean sees a case-only rename and checkpointCommit records it', async (t) => {
  const repo = await makeRepo({ files: { 'Src/Foo.txt': 'hi\n', 'keep.txt': 'x\n' } });
  try {
    if ((await repo.git('config', '--bool', 'core.ignorecase').catch(() => 'false')) !== 'true') {
      t.skip('needs a case-insensitive filesystem');
      return;
    }
    // Through a temporary name, as a case-insensitive filesystem requires.
    await rename(join(repo.dir, 'Src', 'Foo.txt'), join(repo.dir, 'Src', 'tmp'));
    await rename(join(repo.dir, 'Src', 'tmp'), join(repo.dir, 'Src', 'foo.txt'));
    await rename(join(repo.dir, 'Src'), join(repo.dir, 'tmp-dir'));
    await rename(join(repo.dir, 'tmp-dir'), join(repo.dir, 'src'));
    assert.equal(await isClean(repo.dir), false);
    assert.ok(await checkpointCommit(repo.dir, { message: 'chore: rename', trailers: {} }), 'the rename is committed');
    assert.deepEqual((await repo.git('ls-files')).split('\n').filter((p) => /foo/i.test(p)), ['src/foo.txt']);
    assert.equal(await isClean(repo.dir), true);
  } finally {
    await repo.cleanup();
  }
});

test('a case-only rename of a tracked file that an ignore rule now names is still recorded', async (t) => {
  const repo = await makeRepo({ files: { 'keep.txt': 'x\n' } });
  try {
    if ((await repo.git('config', '--bool', 'core.ignorecase').catch(() => 'false')) !== 'true') {
      t.skip('needs a case-insensitive filesystem');
      return;
    }
    await repo.write('.gitignore', `${await repo.read('.gitignore')}Build/\n`);
    await repo.write('Build/out.txt', 'kept on purpose\n');
    await repo.git('add', '-f', 'Build/out.txt', '.gitignore');
    await repo.git('commit', '-qm', 'chore: track a built file');
    await rename(join(repo.dir, 'Build'), join(repo.dir, 'tmp-dir'));
    await rename(join(repo.dir, 'tmp-dir'), join(repo.dir, 'build'));
    assert.ok(await checkpointCommit(repo.dir, { message: 'chore: rename', trailers: {} }), 'the rename is committed');
    assert.deepEqual((await repo.git('ls-files')).split('\n').filter((p) => /out\.txt$/.test(p)), ['build/out.txt']);
  } finally {
    await repo.cleanup();
  }
});

test('core.ignorecase on a case-sensitive filesystem never turns two files into a rename', async (t) => {
  const repo = await makeRepo({ files: { 'Foo.txt': 'tracked\n' } });
  try {
    if ((await repo.git('config', '--bool', 'core.ignorecase').catch(() => 'false')) === 'true') {
      t.skip('needs a case-sensitive filesystem');
      return;
    }
    // A repository copied from macOS keeps core.ignorecase = true.
    await repo.git('config', 'core.ignorecase', 'true');
    await repo.write('foo.txt', 'a different file\n');
    await checkpointCommit(repo.dir, { message: 'chore: checkpoint', trailers: {} });
    assert.ok((await repo.git('ls-files')).split('\n').includes('Foo.txt'), 'Foo.txt is still tracked');
  } finally {
    await repo.cleanup();
  }
});

test('a relative tmpDir resolves against the process, consistently', async () => {
  const repo = await makeRepo({ files: { 'a.txt': 'a\n' } });
  const elsewhere = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-cwd-')));
  const saved = process.cwd();
  try {
    process.chdir(elsewhere);
    await repo.write('a.txt', 'b\n');
    const d = await tempIndexDiff(repo.dir, 'scratch');
    assert.deepEqual(d.files, [{ status: 'M', path: 'a.txt' }]);
    assert.deepEqual(await readdir(join(elsewhere, 'scratch')), []);
  } finally {
    process.chdir(saved);
    await repo.cleanup();
    await rm(elsewhere, { recursive: true, force: true });
  }
});

test('commitTrailers strips CR from CRLF messages', async () => {
  const repo = await makeRepo({ files: { 'a.txt': 'a\n' } });
  try {
    await repo.write('a.txt', 'b\n');
    await repo.git('add', '-A');
    await writeFile(join(repo.dir, '.msg'), 'chore: crlf\r\n\r\nNyitl-Spec: SPEC-001\r\n');
    await repo.git('commit', '-q', '--cleanup=verbatim', '-F', '.msg');
    const sha = /** @type {string} */ (await headSha(repo.dir));
    assert.deepEqual((await commitTrailers(repo.dir, sha))['Nyitl-Spec'], ['SPEC-001']);
  } finally {
    await repo.cleanup();
  }
});

test('special files that git cannot record are removed and reported, not fatal', async () => {
  const repo = await makeRepo({ files: { 'a.txt': 'a\n', 'src/tracked.txt': 't\n' } });
  try {
    const { execFileSync } = await import('node:child_process');
    execFileSync('mkfifo', [join(repo.dir, 'untracked pipe')]);
    await rm(join(repo.dir, 'src', 'tracked.txt'));
    execFileSync('mkfifo', [join(repo.dir, 'src', 'tracked.txt')]);
    await repo.write('src/ok.txt', 'ok\n');
    const d = await tempIndexDiff(repo.dir, tmp(repo));
    assert.deepEqual(byPath(d.files), [{ status: 'A', path: 'src/ok.txt' }, { status: 'D', path: 'src/tracked.txt' }]);
    assert.deepEqual(d.removedSpecial, ['src/tracked.txt']);
    assert.equal(await repo.exists('src/tracked.txt'), false);
    assert.equal(await repo.exists('untracked pipe'), true, 'git ignores untracked special files');
    await rm(join(repo.dir, 'a.txt'));
    execFileSync('mkfifo', [join(repo.dir, 'a.txt')]);
    assert.match(await worktreeTree(repo.dir, tmp(repo)), /^[0-9a-f]{40}$/);
  } finally {
    await repo.cleanup();
  }
});

test('the temp index survives many unreadable files', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root reads any file');
  const repo = await makeRepo({ files: { 'a.txt': 'a\n' } });
  try {
    for (let i = 0; i < 6; i++) {
      await repo.write(`locked-${i}.txt`, 'x\n');
      await chmod(join(repo.dir, `locked-${i}.txt`), 0o000);
    }
    const diff = await tempIndexDiff(repo.dir, tmp(repo));
    assert.equal(diff.removedSpecial.length, 6);
  } finally {
    await repo.cleanup();
  }
});

test('git() ignores GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE inherited from the environment', async () => {
  const repo = await makeRepo({ files: { 'a.txt': 'a\n' } });
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE, GIT_INDEX_FILE: process.env.GIT_INDEX_FILE };
  try {
    process.env.GIT_DIR = join(repo.dir, 'not-a-git-dir');
    process.env.GIT_WORK_TREE = join(repo.dir, 'nowhere');
    process.env.GIT_INDEX_FILE = join(repo.dir, 'bogus-index');
    assert.equal(await isClean(repo.dir), true);
    assert.ok(await headSha(repo.dir));
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await repo.cleanup();
  }
});

test('a crafted file name in git output never makes the temp index delete another file', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root reads any file');
  const { dirname, basename } = await import('node:path');
  const { existsSync } = await import('node:fs');
  const repo = await makeRepo({ files: { 'a.txt': 'a\n' } });
  const victim = join(dirname(repo.dir), `victim-${basename(repo.dir)}.txt`);
  // git prints an unreadable file's name raw: a folder named "x'\nerror: unable to
  // index file '.." holding an unreadable <victim> makes it print a forged line
  // "error: unable to index file '../<victim>'".
  const folder = join(repo.dir, "x'\nerror: unable to index file '..");
  const bait = join(folder, basename(victim));
  try {
    await writeFile(victim, 'keep me\n');
    await mkdir(folder);
    await writeFile(bait, 'bait\n');
    await chmod(bait, 0o000);
    await tempIndexDiff(repo.dir, tmp(repo)).catch(() => {});
    assert.equal(existsSync(victim), true, 'the file outside the repository survives');
  } finally {
    await chmod(bait, 0o644).catch(() => {});
    await rm(victim, { force: true });
    await repo.cleanup();
  }
});

test('commitTrailers handles trailer names that exist on Object.prototype', async () => {
  const repo = await makeRepo({ files: { 'a.txt': 'a\n' } });
  try {
    await repo.git('commit', '-q', '--allow-empty', '-m', 'chore: odd trailers\n\ntoString: one\nconstructor: two\nNyitl-Spec: SPEC-001');
    const t = await commitTrailers(repo.dir, await repo.git('rev-parse', 'HEAD'));
    assert.deepEqual(t.toString, ['one']);
    assert.deepEqual(t.constructor, ['two']);
    assert.deepEqual(t['Nyitl-Spec'], ['SPEC-001']);
  } finally {
    await repo.cleanup();
  }
});
