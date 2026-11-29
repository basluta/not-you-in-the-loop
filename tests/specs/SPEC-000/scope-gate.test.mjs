import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rm, rename, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { makeRepo } from '../../helpers/repo.mjs';
import { specText } from '../../helpers/spec-text.mjs';
import { runScopeGate, restorePaths, isCaseInsensitive } from '../../../packages/core/src/gates/scope.mjs';
import { tempIndexDiff, worktreeTree, treeOf } from '../../../packages/core/src/git.mjs';
import { parseSpec } from '../../../packages/core/src/spec-parser.mjs';
import { resolveConfig } from '../../../packages/core/src/config.mjs';
import { createStore } from '../../../packages/core/src/state-store.mjs';

const FILES = {
  'src/a.txt': 'a\n',
  'src/secret/k.txt': 'key\n',
  'tests/locked.test.mjs': 'locked\n',
  'docs/readme.md': 'docs\n',
  'docs/dir with space/ü.md': 'unicode\n',
  'other/x.txt': 'x\n',
  'other/y.txt': 'same content for rename detection\n',
  'README.md': 'readme\n',
  'AGENTS.md': 'agents\n',
  'packages/a/AGENTS.md': 'nested agents\n',
  'specs/constitution.md': 'constitution\n',
  'specs/GOAL.json': '{}\n',
  'nyitl.config.mjs': 'export default {};\n',
  'docs/[x] *.md': 'glob-like name\n',
};

/**
 * @param {{allow?: string[], deny?: string[], locked?: string[]}} [scope]
 */
async function fixture(scope = {}) {
  const repo = await makeRepo({ files: FILES });
  const text = specText({
    allow: scope.allow ?? ['src/**', 'tests/**'],
    deny: scope.deny ?? ['src/secret/**'],
    locked: scope.locked ?? ['tests/locked.test.mjs'],
    contextFiles: ['packages/a/AGENTS.md'],
  });
  const spec = { id: 'SPEC-001', path: 'specs/SPEC-001.md', text, parsed: parseSpec(text) };
  const config = resolveConfig({ context: { files: ['AGENTS.md'] } });
  const store = createStore(repo.dir);
  const gate = async (/** @type {import('../../../packages/core/src/types.mjs').Violation[]} */ extraViolations = []) => {
    const diff = await tempIndexDiff(repo.dir, store.paths.tmp);
    return runScopeGate({ repo: repo.dir, store, spec, config, goalPath: 'specs/GOAL.json', changedFiles: diff.files, extraViolations });
  };
  /** @returns {Promise<string[]>} paths still changed against HEAD */
  const remaining = async () => (await tempIndexDiff(repo.dir, store.paths.tmp)).files.map((f) => f.path).sort();
  return { repo, store, gate, remaining };
}

test('files inside allow are kept', async () => {
  const f = await fixture();
  try {
    await f.repo.write('src/a.txt', 'changed\n');
    await f.repo.write('src/new.txt', 'new\n');
    const r = await f.gate();
    assert.equal(r.result.name, 'scope');
    assert.equal(r.result.status, 'pass');
    assert.deepEqual(r.violations, []);
    assert.deepEqual(r.restored, []);
    assert.deepEqual(await f.remaining(), ['src/a.txt', 'src/new.txt']);
  } finally {
    await f.repo.cleanup();
  }
});

test('out-of-scope modified, added, deleted, renamed and staged files are restored', async () => {
  const f = await fixture();
  try {
    await f.repo.write('src/a.txt', 'kept\n');
    await f.repo.write('docs/readme.md', 'changed\n');
    await f.repo.git('add', 'docs/readme.md');
    await f.repo.write('docs/new/deep.md', 'new\n');
    await rm(join(f.repo.dir, 'other/x.txt'));
    await rename(join(f.repo.dir, 'other/y.txt'), join(f.repo.dir, 'src/y.txt'));
    await f.repo.write('out/staged.txt', 'staged\n');
    await f.repo.git('add', 'out/staged.txt');
    const r = await f.gate();
    assert.equal(r.result.status, 'fail');
    assert.deepEqual(r.violations.map((v) => `${v.path}:${v.rule}`).sort(), [
      'docs/new/deep.md:outside-allow', 'docs/readme.md:outside-allow', 'other/x.txt:outside-allow', 'other/y.txt:outside-allow', 'out/staged.txt:outside-allow',
    ]);
    assert.deepEqual(await f.remaining(), ['src/a.txt']);
    assert.equal(await f.repo.read('other/y.txt'), 'same content for rename detection\n');
    assert.equal(await f.repo.exists('src/y.txt'), false);
    assert.equal(await f.repo.exists('docs/new'), false, 'empty directories left by deleted files are removed');
    assert.equal(await f.repo.git('diff', '--cached', '--name-only'), '');
    assert.deepEqual(r.restored.sort(), ['docs/new/deep.md', 'docs/readme.md', 'other/x.txt', 'other/y.txt', 'out/staged.txt', 'src/y.txt']);
  } finally {
    await f.repo.cleanup();
  }
});

test('deny wins over allow and locked files are restored', async () => {
  const f = await fixture();
  try {
    await f.repo.write('src/secret/k.txt', 'leaked\n');
    await f.repo.write('tests/locked.test.mjs', 'weakened\n');
    await f.repo.write('tests/other.test.mjs', 'fine\n');
    const r = await f.gate();
    assert.deepEqual(r.violations.map((v) => `${v.path}:${v.rule}`).sort(), ['src/secret/k.txt:deny', 'tests/locked.test.mjs:locked']);
    assert.equal(await f.repo.read('src/secret/k.txt'), 'key\n');
    assert.equal(await f.repo.read('tests/locked.test.mjs'), 'locked\n');
    assert.deepEqual(await f.remaining(), ['tests/other.test.mjs']);
  } finally {
    await f.repo.cleanup();
  }
});

test('global deny applies even with allow **', async () => {
  const f = await fixture({ allow: ['**'], deny: [], locked: [] });
  try {
    for (const p of ['specs/constitution.md', 'specs/GOAL.json', 'AGENTS.md', 'packages/a/AGENTS.md', 'nyitl.config.mjs']) await f.repo.write(p, 'tampered\n');
    await f.repo.write('specs/SPEC-009.md', 'a new spec\n');
    await f.repo.write('anything/else.txt', 'fine\n');
    const r = await f.gate();
    assert.deepEqual(r.violations.map((v) => `${v.path}:${v.rule}`).sort(), [
      'AGENTS.md:global-deny', 'nyitl.config.mjs:global-deny', 'packages/a/AGENTS.md:global-deny',
      'specs/GOAL.json:global-deny', 'specs/SPEC-009.md:global-deny', 'specs/constitution.md:global-deny',
    ]);
    assert.deepEqual(await f.remaining(), ['anything/else.txt']);
  } finally {
    await f.repo.cleanup();
  }
});

test('global deny names the constitution and goal wherever they live, and the harness folders', async () => {
  const { scopeViolations } = await import('../../../packages/core/src/gates/scope.mjs');
  const f = await fixture();
  try {
    const text = specText({ allow: ['**'] });
    const spec = { id: 'SPEC-001', path: 'custom-specs/SPEC-001.md', text, parsed: parseSpec(text) };
    const config = resolveConfig({ paths: { constitution: 'docs/constitution.md', specs: 'custom-specs' } });
    const changedFiles = /** @type {import('../../../packages/core/src/types.mjs').ChangedFile[]} */ ([
      'docs/constitution.md', 'goals/GOAL.json', 'custom-specs/SPEC-002.md', '.nyitl/state.json', '.nyitl/receipts/SPEC-001/0001.json',
      '.git/config', '.git/hooks/pre-commit', 'docs/fine.md', 'specs/not-the-specs.md',
    ].map((path) => ({ status: 'M', path })));
    const r = await scopeViolations({ repo: f.repo.dir, spec, config, goalPath: 'goals/GOAL.json', changedFiles });
    assert.deepEqual(r.violations.map((v) => `${v.path}:${v.rule}`).sort(), [
      '.git/config:global-deny', '.git/hooks/pre-commit:global-deny', '.nyitl/receipts/SPEC-001/0001.json:global-deny', '.nyitl/state.json:global-deny',
      'custom-specs/SPEC-002.md:global-deny', 'docs/constitution.md:global-deny', 'goals/GOAL.json:global-deny',
    ]);
  } finally {
    await f.repo.cleanup();
  }
});

test('matching is case-sensitive when the repository is', async () => {
  const { scopeViolations } = await import('../../../packages/core/src/gates/scope.mjs');
  const f = await fixture();
  try {
    await f.repo.git('config', 'core.ignorecase', 'false');
    const text = specText({ allow: ['src/**'], deny: ['src/secret/**'], locked: [] });
    const spec = { id: 'SPEC-001', path: 'specs/SPEC-001.md', text, parsed: parseSpec(text) };
    const changedFiles = /** @type {import('../../../packages/core/src/types.mjs').ChangedFile[]} */ ([{ status: 'A', path: 'SRC/ok.txt' }, { status: 'A', path: 'src/Secret/k.txt' }]);
    const r = await scopeViolations({ repo: f.repo.dir, spec, config: resolveConfig({}), goalPath: 'specs/GOAL.json', changedFiles });
    assert.deepEqual(r.violations.map((v) => `${v.path}:${v.rule}`), ['SRC/ok.txt:outside-allow'], 'src/Secret is not src/secret here');
  } finally {
    await f.repo.cleanup();
  }
});

test('case-only rename outside allow is undone', async (t) => {
  const f = await fixture();
  try {
    if (!(await isCaseInsensitive(f.repo.dir))) {
      t.skip('the filesystem is case-sensitive');
      return;
    }
    await rename(join(f.repo.dir, 'README.md'), join(f.repo.dir, 'readme.md'));
    const r = await f.gate();
    assert.equal(r.result.status, 'fail');
    assert.ok(r.violations.some((v) => v.path === 'readme.md' && v.rule === 'outside-allow'));
    const names = await readdir(f.repo.dir);
    assert.ok(names.includes('README.md'));
    assert.ok(!names.includes('readme.md'));
    assert.deepEqual(await f.remaining(), []);
  } finally {
    await f.repo.cleanup();
  }
});

test('only-new-files builder is not an empty diff', async () => {
  const f = await fixture();
  try {
    await f.repo.write('src/only-new.txt', 'new\n');
    const r = await f.gate();
    assert.equal(r.result.status, 'pass');
    assert.notEqual(r.postScopeTree, await treeOf(f.repo.dir, 'HEAD'));
    assert.equal(r.postScopeTree, await worktreeTree(f.repo.dir, f.store.paths.tmp));
  } finally {
    await f.repo.cleanup();
  }
});

test('extra violations fail the gate', async () => {
  const f = await fixture();
  try {
    const r = await f.gate([{ path: null, rule: 'agent-commit' }]);
    assert.equal(r.result.status, 'fail');
    assert.deepEqual(r.violations, [{ path: null, rule: 'agent-commit' }]);
    assert.deepEqual(r.restored, []);
    assert.equal(r.postScopeTree, await treeOf(f.repo.dir, 'HEAD'));
  } finally {
    await f.repo.cleanup();
  }
});

test('paths with spaces and unicode are restored', async () => {
  const f = await fixture();
  try {
    await f.repo.write('docs/dir with space/ü.md', 'changed\n');
    await f.repo.write('docs/ä ö [x] *.md', 'new\n');
    const r = await f.gate();
    assert.deepEqual(r.violations.map((v) => v.path).sort(), ['docs/dir with space/ü.md', 'docs/ä ö [x] *.md']);
    assert.equal(await f.repo.read('docs/dir with space/ü.md'), 'unicode\n');
    assert.equal(await f.repo.exists('docs/ä ö [x] *.md'), false);
    assert.deepEqual(await f.remaining(), []);
  } finally {
    await f.repo.cleanup();
  }
});

test('restorePaths to a worktree snapshot undoes later edits and keeps uncommitted earlier work', async () => {
  const f = await fixture();
  try {
    await f.repo.write('src/a.txt', 'builder work\n');
    await f.repo.git('add', 'src/a.txt');
    const snapshot = await worktreeTree(f.repo.dir, f.store.paths.tmp);
    await f.repo.write('src/a.txt', 'auditor edit\n');
    await f.repo.write('src/auditor-new.txt', 'auditor file\n');
    await restorePaths(f.repo.dir, ['src/a.txt', 'src/auditor-new.txt'], { source: snapshot });
    assert.equal(await f.repo.read('src/a.txt'), 'builder work\n');
    assert.equal(await f.repo.exists('src/auditor-new.txt'), false);
    assert.equal(await f.repo.git('diff', '--cached', '--name-only'), 'src/a.txt', 'the index is left alone');
  } finally {
    await f.repo.cleanup();
  }
});

test('a file replacing a tracked directory never unstages the allowed files under it', async () => {
  const f = await fixture({ allow: ['src/sub/**'], deny: [], locked: [] });
  try {
    await f.repo.write('src/sub/keep.txt', 'keep\n');
    await f.repo.git('add', '-A');
    await f.repo.git('commit', '-qm', 'chore: add sub');
    await rm(join(f.repo.dir, 'src/sub'), { recursive: true });
    await f.repo.write('src/sub', 'a file where a directory was\n');
    const r = await f.gate();
    assert.equal(r.result.status, 'fail');
    assert.ok(r.violations.some((v) => v.path === 'src/sub'));
    assert.equal(await f.repo.exists('src/sub'), false, 'the file outside allow is removed');
    assert.equal(await f.repo.exists('src/sub/keep.txt'), false, 'the allowed deletion under it is not undone');
    assert.equal(await f.repo.git('diff', '--cached', '--name-only'), '', 'the index still matches HEAD');
  } finally {
    await f.repo.cleanup();
  }
});

test('restorePaths refuses paths outside the repository', async () => {
  const f = await fixture();
  try {
    for (const bad of ['', '.', '/etc/hosts', '../outside', 'a/../../b', '.git/config', '.git']) {
      await assert.rejects(restorePaths(f.repo.dir, [bad]), /restore/, JSON.stringify(bad));
    }
    assert.equal(await f.repo.exists('.git/config'), true);
    await restorePaths(f.repo.dir, []);
  } finally {
    await f.repo.cleanup();
  }
});

test('matching is case-insensitive when the repository is', async () => {
  const f = await fixture();
  try {
    await f.repo.git('config', 'core.ignorecase', 'true');
    const diff = /** @type {import('../../../packages/core/src/types.mjs').ChangedFile[]} */ ([
      { status: 'M', path: 'TESTS/LOCKED.test.mjs' },
      { status: 'M', path: 'agents.md' },
      { status: 'M', path: 'SRC/Secret/k.txt' },
      { status: 'A', path: 'SRC/ok.txt' },
    ]);
    const { scopeViolations } = await import('../../../packages/core/src/gates/scope.mjs');
    const text = specText({ allow: ['src/**', 'tests/**'], deny: ['src/secret/**'], locked: ['tests/locked.test.mjs'] });
    const spec = { id: 'SPEC-001', path: 'specs/SPEC-001.md', text, parsed: parseSpec(text) };
    const r = await scopeViolations({ repo: f.repo.dir, spec, config: resolveConfig({ context: { files: ['AGENTS.md'] } }), goalPath: 'specs/GOAL.json', changedFiles: diff });
    assert.deepEqual(r.violations.map((v) => `${v.path}:${v.rule}`), ['TESTS/LOCKED.test.mjs:locked', 'agents.md:global-deny', 'SRC/Secret/k.txt:deny']);
  } finally {
    await f.repo.cleanup();
  }
});

test('the first matching rule names the violation; renames out of allow restore both sides', async () => {
  const f = await fixture({ allow: ['**'], deny: ['specs/**', 'tests/**'], locked: ['AGENTS.md', 'tests/locked.test.mjs'] });
  try {
    await f.repo.write('AGENTS.md', 'x\n');
    await f.repo.write('tests/locked.test.mjs', 'x\n');
    await f.repo.write('specs/constitution.md', 'x\n');
    const r = await f.gate();
    assert.deepEqual(r.violations.map((v) => `${v.path}:${v.rule}`).sort(), ['AGENTS.md:global-deny', 'specs/constitution.md:global-deny', 'tests/locked.test.mjs:locked']);
  } finally {
    await f.repo.cleanup();
  }
  const g = await fixture();
  try {
    await rename(join(g.repo.dir, 'src/a.txt'), join(g.repo.dir, 'docs/moved.txt'));
    await g.repo.write('docs/[x] *.md', 'changed\n');
    await g.repo.git('add', 'docs/[x] *.md');
    const r = await g.gate();
    assert.ok(r.violations.some((v) => v.path === 'docs/moved.txt'));
    assert.equal(await g.repo.read('src/a.txt'), 'a\n');
    assert.equal(await g.repo.exists('docs/moved.txt'), false);
    assert.equal(await g.repo.read('docs/[x] *.md'), 'glob-like name\n');
    assert.deepEqual(await g.remaining(), []);
    assert.equal(await g.repo.git('diff', '--cached', '--name-only'), '');
  } finally {
    await g.repo.cleanup();
  }
});

test('restorePaths never follows a symlink that replaced a tracked directory', async () => {
  const f = await fixture();
  const { mkdtemp, writeFile, symlink, readFile, lstat } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const outside = await mkdtemp(join(tmpdir(), 'nyitl-outside-'));
  try {
    await writeFile(join(outside, 'a.txt'), 'outside data\n');
    await rm(join(f.repo.dir, 'src'), { recursive: true, force: true });
    await symlink(outside, join(f.repo.dir, 'src'));
    await restorePaths(f.repo.dir, ['src/a.txt', 'src/secret/k.txt', 'src']);
    assert.equal(await readFile(join(outside, 'a.txt'), 'utf8'), 'outside data\n', 'the link target is untouched');
    assert.equal((await lstat(join(f.repo.dir, 'src'))).isDirectory(), true, 'src is a real directory again');
    assert.equal(await f.repo.read('src/a.txt'), 'a\n');
    assert.equal(await f.repo.read('src/secret/k.txt'), 'key\n');
  } finally {
    await f.repo.cleanup();
    await rm(outside, { recursive: true, force: true });
  }
});

test('restorePaths replaces a file that took the place of a tracked directory', async () => {
  const f = await fixture();
  const { writeFile } = await import('node:fs/promises');
  try {
    await rm(join(f.repo.dir, 'src'), { recursive: true, force: true });
    await writeFile(join(f.repo.dir, 'src'), 'a file now\n');
    // Only the denied file is listed: the blocking file itself may sit inside allow.
    await restorePaths(f.repo.dir, ['src/secret/k.txt']);
    assert.equal(await f.repo.read('src/secret/k.txt'), 'key\n');
  } finally {
    await f.repo.cleanup();
  }
});
