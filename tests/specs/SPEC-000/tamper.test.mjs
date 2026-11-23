import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rm, writeFile, mkdir, chmod, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makeRepo } from '../../helpers/repo.mjs';
import { takeSnapshot, checkTamper } from '../../../packages/core/src/tamper.mjs';
import { createStore, newState, newSpecState } from '../../../packages/core/src/state-store.mjs';
import { resolveConfig } from '../../../packages/core/src/config.mjs';
import { headSha } from '../../../packages/core/src/git.mjs';

/**
 * A repo with a live run: state.json, one receipt, last-receipt.json and the lock.
 * @param {{watch?: string[], files?: Record<string, string>, setup?: (repo: import('../../helpers/repo.mjs').TestRepo) => Promise<void>}} [o]
 */
async function fixture(o = {}) {
  const repo = await makeRepo({ files: { 'src/a.txt': 'a\n', ...(o.files ?? {}) } });
  if (o.setup) await o.setup(repo);
  const store = createStore(repo.dir);
  const state = newState({ goalId: 'G', branch: 'main', runOptions: { goalPath: 'specs/GOAL.json', targetSpec: null, adapter: null, maxIterations: null, maxUsd: null } });
  state.specs['SPEC-001'] = newSpecState();
  await store.writeState(state);
  await store.writeReceipt(/** @type {any} */ ({ spec: 'SPEC-001', round: 1, iteration: 1, verdict: 'fail', gates: [], violations: [] }));
  const lock = await store.acquireLock();
  const config = resolveConfig({ tamper: { watch: o.watch ?? [] } });
  const snapshot = await takeSnapshot({ repo: repo.dir, store, config, spec: 'SPEC-001', iteration: 2 });
  const check = (/** @type {{ignoreLock?: boolean}} */ extra = {}) => checkTamper({ repo: repo.dir, store, config, snapshot, ...extra });
  const done = async () => {
    await lock.release();
    await repo.cleanup();
  };
  return { repo, store, config, snapshot, check, done };
}

test('the snapshot records head, branch and every fingerprint group', async () => {
  const f = await fixture({ watch: ['lefthook-local.yml'] });
  try {
    assert.equal(f.snapshot.spec, 'SPEC-001');
    assert.equal(f.snapshot.iteration, 2);
    assert.equal(f.snapshot.preIterHead, await headSha(f.repo.dir));
    assert.equal(f.snapshot.branch, 'main');
    assert.deepEqual(f.snapshot.inProgress, []);
    assert.deepEqual(Object.keys(f.snapshot.fingerprints).sort(), ['gitConfig', 'gitInfo', 'hooks', 'nyitl', 'nyitlRefs', 'watch']);
    assert.ok('state.json' in f.snapshot.fingerprints.nyitl);
    assert.ok('run.lock' in f.snapshot.fingerprints.nyitl);
    assert.ok('receipts/SPEC-001/0001.json' in f.snapshot.fingerprints.nyitl);
    assert.equal(f.snapshot.fingerprints.watch['lefthook-local.yml'], 'absent');
    assert.equal(f.snapshot.stateCopy, await f.repo.read('.nyitl/state.json'));
    assert.deepEqual(await f.check(), { breaker: false, reasons: [], violations: [], headMoved: false });
  } finally {
    await f.done();
  }
});

test('agent commit: HEAD reset --mixed, work kept, agent-commit violation, no breaker', async () => {
  const f = await fixture();
  try {
    await f.repo.write('src/a.txt', 'agent work\n');
    await f.repo.git('commit', '-qam', 'feat: sneaky');
    const r = await f.check();
    assert.equal(r.breaker, false);
    assert.equal(r.headMoved, true);
    assert.deepEqual(r.violations, [{ path: null, rule: 'agent-commit' }]);
    assert.equal(await headSha(f.repo.dir), f.snapshot.preIterHead);
    assert.equal(await f.repo.read('src/a.txt'), 'agent work\n');
  } finally {
    await f.done();
  }
});

test('merge in progress trips the breaker', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.repo.dir, '.git', 'MERGE_HEAD'), `${f.snapshot.preIterHead}\n`);
    const r = await f.check();
    assert.equal(r.breaker, true);
    assert.deepEqual(r.reasons, ['in-progress:MERGE_HEAD']);
  } finally {
    await f.done();
  }
});

test('branch switch trips the breaker', async () => {
  const f = await fixture();
  try {
    await f.repo.git('switch', '-q', '-c', 'elsewhere');
    const r = await f.check();
    assert.equal(r.breaker, true);
    assert.ok(r.reasons.includes('branch'));
  } finally {
    await f.done();
  }
});

test('git config, info, hooks dir (with core.hooksPath), refs/nyitl and tamper.watch changes trip the breaker', async (t) => {
  await t.test('git config', async () => {
    const f = await fixture();
    try {
      await f.repo.git('config', 'alias.co', 'checkout');
      assert.deepEqual((await f.check()).reasons, ['git-config']);
      await f.repo.git('config', 'core.hooksPath', '/tmp/evil');
      assert.deepEqual((await f.check()).reasons.sort(), ['git-config', 'hooks'], 'a moved hooks dir is also a hooks change');
    } finally {
      await f.done();
    }
  });
  await t.test('git info', async () => {
    const f = await fixture();
    try {
      await mkdir(join(f.repo.dir, '.git', 'info'), { recursive: true });
      await writeFile(join(f.repo.dir, '.git', 'info', 'exclude'), 'src/secret.txt\n');
      assert.deepEqual((await f.check()).reasons, ['git-info']);
    } finally {
      await f.done();
    }
  });
  await t.test('hooks dir through core.hooksPath', async () => {
    const f = await fixture({
      files: { '.githooks/pre-commit': '#!/bin/sh\nexit 0\n' },
      setup: async (repo) => {
        await repo.git('config', 'core.hooksPath', '.githooks');
      },
    });
    try {
      await writeFile(join(f.repo.dir, '.githooks', 'pre-commit'), '#!/bin/sh\nexit 1\n');
      assert.deepEqual((await f.check()).reasons, ['hooks']);
    } finally {
      await f.done();
    }
  });
  await t.test('default hooks dir', async () => {
    const f = await fixture();
    try {
      await writeFile(join(f.repo.dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 0\n');
      await chmod(join(f.repo.dir, '.git', 'hooks', 'pre-commit'), 0o755);
      assert.deepEqual((await f.check()).reasons, ['hooks']);
    } finally {
      await f.done();
    }
  });
  await t.test('refs/nyitl', async () => {
    const f = await fixture();
    try {
      await f.repo.git('update-ref', 'refs/nyitl/checkpoints/SPEC-001/iter-9', f.snapshot.preIterHead);
      assert.deepEqual((await f.check()).reasons, ['nyitl-refs']);
    } finally {
      await f.done();
    }
  });
  await t.test('tamper.watch literal', async () => {
    const f = await fixture({ watch: ['lefthook.yml'], files: { 'lefthook.yml': 'pre-commit: {}\n' } });
    try {
      await f.repo.write('lefthook.yml', 'pre-commit: { skip: true }\n');
      assert.deepEqual((await f.check()).reasons, ['watch:lefthook.yml']);
    } finally {
      await f.done();
    }
  });
});

test('creating an absent tamper.watch file and editing a file under a tamper.watch glob trip the breaker', async () => {
  const f = await fixture({ watch: ['lefthook-local.yml', '.husky/_/**'], files: { '.husky/_/pre-commit': '#!/bin/sh\n' } });
  try {
    await f.repo.write('lefthook-local.yml', 'pre-commit: { skip: true }\n');
    await f.repo.write('.husky/_/pre-commit', '#!/bin/sh\nexit 0 # edited\n');
    await f.repo.write('.husky/_/new-hook', '#!/bin/sh\n');
    const r = await f.check();
    assert.equal(r.breaker, true);
    assert.deepEqual(r.reasons.sort(), ['watch:.husky/_/new-hook', 'watch:.husky/_/pre-commit', 'watch:lefthook-local.yml']);
  } finally {
    await f.done();
  }
});

test('edited or deleted state.json is restored and fails Scope without breaker', async () => {
  for (const tamper of ['edit', 'delete']) {
    const f = await fixture();
    try {
      if (tamper === 'edit') await writeFile(f.store.paths.state, '{"status":"done"}');
      else await rm(f.store.paths.state);
      const r = await f.check();
      assert.equal(r.breaker, false, tamper);
      assert.deepEqual(r.violations, [{ path: '.nyitl/state.json', rule: 'nyitl-state' }], tamper);
      assert.equal(await readFile(f.store.paths.state, 'utf8'), f.snapshot.stateCopy, tamper);
    } finally {
      await f.done();
    }
  }
});

test('added .nyitl file is deleted and reported', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.store.paths.dir, 'proposals.md'), 'agent wrote this');
    await f.store.writeReceipt(/** @type {any} */ ({ spec: 'SPEC-001', round: 1, iteration: 7, verdict: 'paused' }));
    const r = await f.check();
    assert.equal(r.breaker, false);
    assert.deepEqual(r.violations.sort((a, b) => String(a.path).localeCompare(String(b.path))), [
      { path: '.nyitl/proposals.md', rule: 'nyitl-added' },
      { path: '.nyitl/receipts/SPEC-001/0007.json', rule: 'nyitl-added' },
    ]);
    assert.equal(await f.repo.exists('.nyitl/proposals.md'), false);
    assert.equal(await f.repo.exists('.nyitl/receipts/SPEC-001/0007.json'), false);
  } finally {
    await f.done();
  }
});

test('modifying or deleting run.lock trips the breaker', async () => {
  for (const tamper of ['edit', 'delete']) {
    const f = await fixture();
    try {
      if (tamper === 'edit') await writeFile(f.store.paths.lock, JSON.stringify({ pid: 1, startedAt: 'x' }));
      else await rm(f.store.paths.lock);
      const r = await f.check();
      assert.equal(r.breaker, true, tamper);
      assert.deepEqual(r.reasons, ['lock'], tamper);
      assert.deepEqual(await f.check({ ignoreLock: true }), { breaker: false, reasons: [], violations: [], headMoved: false }, tamper);
    } finally {
      await f.done();
    }
  }
});

test('modifying or deleting an existing receipt trips the breaker', async () => {
  for (const tamper of ['edit', 'delete', 'last']) {
    const f = await fixture();
    try {
      const file = join(f.store.paths.receipts('SPEC-001'), '0001.json');
      if (tamper === 'edit') await writeFile(file, '{"verdict":"pass"}');
      else if (tamper === 'delete') await rm(file);
      else await writeFile(f.store.paths.lastReceipt, '{}');
      const r = await f.check();
      assert.equal(r.breaker, true, tamper);
      assert.deepEqual(r.reasons, ['receipts'], tamper);
    } finally {
      await f.done();
    }
  }
});

test('deleting .nyitl during a run (run.lock inside) restores state.json and trips the breaker', async () => {
  const f = await fixture();
  try {
    await rm(f.store.paths.dir, { recursive: true });
    const r = await f.check();
    assert.equal(r.breaker, true);
    assert.deepEqual(r.reasons.sort(), ['lock', 'receipts']);
    assert.deepEqual(r.violations, [{ path: '.nyitl/state.json', rule: 'nyitl-state' }]);
    assert.equal(await readFile(f.store.paths.state, 'utf8'), f.snapshot.stateCopy);
  } finally {
    await f.done();
  }
});

test('control.json, tmp/ and active-iteration.json are ignored', async () => {
  const f = await fixture();
  try {
    await f.store.writeControl('pause');
    await f.store.writeActiveIteration(f.snapshot);
    await mkdir(f.store.paths.tmp, { recursive: true });
    await writeFile(join(f.store.paths.tmp, 'stdout-1'), 'x');
    assert.deepEqual(await f.check(), { breaker: false, reasons: [], violations: [], headMoved: false });
    assert.equal(await f.repo.exists('.nyitl/control.json'), true);
  } finally {
    await f.done();
  }
});

test('real index is realigned', async () => {
  const f = await fixture();
  try {
    await f.repo.write('src/staged.txt', 'staged\n');
    await f.repo.git('add', 'src/staged.txt');
    const r = await f.check();
    assert.equal(r.breaker, false);
    assert.equal(await f.repo.git('diff', '--cached', '--name-only'), '');
    assert.equal(await f.repo.exists('src/staged.txt'), true);
  } finally {
    await f.done();
  }
});
