import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile, chmod } from 'node:fs/promises';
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
