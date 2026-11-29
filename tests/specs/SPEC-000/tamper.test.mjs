import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rm, writeFile, mkdir, chmod, readFile, rename, symlink, cp, lstat, mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeRepo } from '../../helpers/repo.mjs';
import { takeSnapshot, checkTamper } from '../../../packages/core/src/tamper.mjs';
import { createStore, newState, newSpecState } from '../../../packages/core/src/state-store.mjs';
import { resolveConfig } from '../../../packages/core/src/config.mjs';
import { headSha } from '../../../packages/core/src/git.mjs';
import { makeRepo as makeBareRepo } from '../../helpers/repo.mjs';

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

test('a commit on another branch trips the breaker and that branch is never reset', async () => {
  const f = await fixture();
  try {
    await f.repo.git('switch', '-q', '-c', 'elsewhere');
    await f.repo.write('src/a.txt', 'agent work\n');
    await f.repo.git('commit', '-qam', 'feat: on another branch');
    const tip = await headSha(f.repo.dir);
    const r = await f.check();
    assert.equal(r.breaker, true);
    assert.ok(r.reasons.includes('branch'));
    assert.equal(r.headMoved, true);
    assert.equal(await headSha(f.repo.dir), tip, 'no reset --mixed onto another branch: a human must look');
    assert.equal(await f.repo.git('rev-parse', 'elsewhere'), tip);
    assert.equal(await f.repo.git('rev-parse', 'main'), f.snapshot.preIterHead);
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
      const r = await f.check();
      assert.equal(r.breaker, true);
      assert.deepEqual(r.reasons, ['git-info']);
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
      const r = await f.check();
      assert.equal(r.breaker, true);
      assert.deepEqual(r.reasons, ['nyitl-refs']);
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
    await writeFile(join(f.store.paths.receipts('SPEC-001'), '0007.json'), '{}');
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

/** @param {string} path */
const mkfifo = (path) => execFileSync('mkfifo', [path]);

/**
 * Runs `fn` and fails if it takes longer than `ms` (a hang on a FIFO would block forever).
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @returns {Promise<T>}
 */
async function within(promise, ms) {
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  try {
    return /** @type {T} */ (await Promise.race([promise, timeout]));
  } finally {
    clearTimeout(timer);
  }
}

test('in-progress operations and a tampered config are left intact for the human', async () => {
  for (const op of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']) {
    const f = await fixture();
    try {
      // A real rebase keeps its state in a folder, often without REBASE_HEAD.
      if (op.startsWith('rebase-')) await mkdir(join(f.repo.dir, '.git', op));
      else await writeFile(join(f.repo.dir, '.git', op), `${f.snapshot.preIterHead}\n`);
      const r = await f.check();
      assert.equal(r.breaker, true, op);
      assert.deepEqual(r.reasons, [`in-progress:${op}`]);
      assert.equal(existsSync(join(f.repo.dir, '.git', op)), true, `${op} survives`);
    } finally {
      await f.done();
    }
  }
  // An operation already in progress when the iteration started still trips it: the
  // next checkpoint would conclude it, and the agent could rewrite its state unseen.
  const before = await fixture({ setup: async (repo) => writeFile(join(repo.dir, '.git', 'MERGE_HEAD'), `${await headSha(repo.dir)}\n`) });
  try {
    const r = await before.check();
    assert.equal(r.breaker, true);
    assert.deepEqual(r.reasons, ['in-progress:MERGE_HEAD']);
  } finally {
    await before.done();
  }
  const f = await fixture();
  try {
    const probe = join(f.repo.dir, '.nyitl', 'tmp', 'fsmonitor-ran');
    await mkdir(join(f.repo.dir, '.nyitl', 'tmp'), { recursive: true });
    await f.repo.write('src/a.txt', 'agent\n');
    await f.repo.git('commit', '-qam', 'feat: sneaky');
    await f.repo.git('config', 'core.fsmonitor', `touch ${probe}; false`);
    const r = await f.check();
    assert.equal(r.breaker, true);
    assert.deepEqual(r.reasons, ['git-config']);
    assert.equal(existsSync(probe), false, 'the agent\'s fsmonitor never runs');
  } finally {
    await f.done();
  }
  const bare = await fixture();
  try {
    await bare.repo.git('config', 'core.bare', 'true');
    const r = await bare.check();
    assert.deepEqual(r.reasons, ['git-config']);
  } finally {
    await bare.repo.git('config', 'core.bare', 'false');
    await bare.done();
  }
});

test('a hooks path moved to a directory full of special files is reported, not walked', async () => {
  const f = await fixture();
  try {
    const odd = join(f.repo.dir, '.nyitl', 'tmp', 'odd');
    await mkdir(odd, { recursive: true });
    mkfifo(join(odd, 'pipe'));
    await f.repo.git('config', 'core.hooksPath', odd);
    const r = await within(f.check(), 10000);
    assert.deepEqual(r.reasons.sort(), ['git-config', 'hooks']);
  } finally {
    await f.done();
  }
});

test('FIFOs and odd names in .nyitl are removed without hanging', async () => {
  const f = await fixture();
  try {
    mkfifo(join(f.store.paths.dir, 'pipe'));
    await writeFile(join(f.store.paths.dir, '__proto__'), 'hidden');
    await writeFile(join(f.store.paths.dir, 'toString'), 'inherited');
    await mkdir(join(f.store.paths.dir, 'rogue', 'deep'), { recursive: true });
    await writeFile(join(f.store.paths.dir, 'rogue', 'deep', 'x'), 'x');
    await mkdir(join(f.store.paths.dir, 'empty-dir'));
    const r = await within(f.check(), 10000);
    assert.equal(r.breaker, false);
    assert.deepEqual(r.violations.map((v) => v.path).sort(), ['.nyitl/__proto__', '.nyitl/empty-dir', '.nyitl/pipe', '.nyitl/rogue', '.nyitl/toString']);
    for (const name of ['pipe', '__proto__', 'toString', 'rogue', 'empty-dir']) assert.equal(existsSync(join(f.store.paths.dir, name)), false, name);
  } finally {
    await f.done();
  }
});

test('hook permission changes trip the breaker', async () => {
  const f = await fixture({
    setup: async (repo) => {
      await writeFile(join(repo.dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n');
      await chmod(join(repo.dir, '.git', 'hooks', 'pre-commit'), 0o755);
    },
  });
  try {
    await chmod(join(f.repo.dir, '.git', 'hooks', 'pre-commit'), 0o644);
    const r = await f.check();
    assert.equal(r.breaker, true);
    assert.deepEqual(r.reasons, ['hooks']);
  } finally {
    await f.done();
  }
});

test('swapping watched directories for symlinks or files is detected and repaired', async () => {
  const hooks = await fixture();
  try {
    const copy = join(hooks.repo.dir, '.nyitl', 'tmp', 'hooks-copy');
    await mkdir(join(hooks.repo.dir, '.nyitl', 'tmp'), { recursive: true });
    await cp(join(hooks.repo.dir, '.git', 'hooks'), copy, { recursive: true });
    await rm(join(hooks.repo.dir, '.git', 'hooks'), { recursive: true });
    await symlink(copy, join(hooks.repo.dir, '.git', 'hooks'));
    assert.deepEqual((await hooks.check()).reasons, ['hooks']);
  } finally {
    await hooks.done();
  }
  const nyitl = await fixture();
  try {
    const away = `${nyitl.repo.dir}-nyitl-copy`;
    await rename(nyitl.store.paths.dir, away);
    await symlink(away, nyitl.store.paths.dir);
    const r = await nyitl.check({ ignoreLock: true });
    assert.equal(r.breaker, true);
    assert.ok(r.reasons.includes('receipts'));
    assert.equal((await lstat(nyitl.store.paths.dir)).isDirectory(), true, '.nyitl is a real directory again');
    assert.equal(await readFile(nyitl.store.paths.state, 'utf8'), nyitl.snapshot.stateCopy);
    await rm(away, { recursive: true, force: true });
  } finally {
    await nyitl.done();
  }
  const asFile = await fixture();
  try {
    await rm(asFile.store.paths.dir, { recursive: true });
    await writeFile(asFile.store.paths.dir, 'not a directory');
    const r = await asFile.check({ ignoreLock: true });
    assert.equal(r.breaker, true);
    assert.equal(await readFile(asFile.store.paths.state, 'utf8'), asFile.snapshot.stateCopy);
  } finally {
    await asFile.done();
  }
  const stateDir = await fixture();
  try {
    await rm(stateDir.store.paths.state);
    await mkdir(join(stateDir.store.paths.state, 'inner'), { recursive: true });
    await writeFile(join(stateDir.store.paths.state, 'inner', 'f'), 'x');
    const r = await stateDir.check();
    assert.equal(r.breaker, false);
    assert.equal(await readFile(stateDir.store.paths.state, 'utf8'), stateDir.snapshot.stateCopy);
  } finally {
    await stateDir.done();
  }
});

test('deleting watched files and creating files under an absent glob prefix trip the breaker', async () => {
  const f = await fixture({ watch: ['lefthook.yml', '.husky/_/**', 'hooks-new/**'], files: { 'lefthook.yml': 'x\n', '.husky/_/pre-commit': '#!/bin/sh\n' } });
  try {
    await rm(join(f.repo.dir, 'lefthook.yml'));
    await rm(join(f.repo.dir, '.husky/_/pre-commit'));
    await f.repo.write('hooks-new/h', 'x');
    const r = await f.check();
    assert.deepEqual(r.reasons.sort(), ['watch:.husky/_/pre-commit', 'watch:hooks-new/', 'watch:hooks-new/h', 'watch:lefthook.yml']);
  } finally {
    await f.done();
  }
});

test('a root-level watch glob only looks at matching paths', async () => {
  const f = await fixture({ watch: ['lefthook*.yml'] });
  try {
    await mkdir(join(f.repo.dir, 'node_modules'), { recursive: true });
    mkfifo(join(f.repo.dir, 'node_modules', 'pipe'));
    mkfifo(join(f.repo.dir, 'src', 'pipe'));
    await f.repo.write('lefthook-local.yml', 'x');
    const r = await within(f.check(), 10000);
    assert.deepEqual(r.reasons, ['watch:lefthook-local.yml']);
  } finally {
    await rm(join(f.repo.dir, 'src', 'pipe'), { force: true });
    await f.done();
  }
});

test('refs/nyitl turned into a symbolic ref is detected', async () => {
  const f = await fixture({
    setup: async (repo) => {
      await repo.git('update-ref', 'refs/nyitl/checkpoints/SPEC-001/iter-1', 'HEAD');
    },
  });
  try {
    await f.repo.git('symbolic-ref', 'refs/nyitl/checkpoints/SPEC-001/iter-1', 'refs/heads/main');
    const r = await f.check();
    assert.deepEqual(r.reasons, ['nyitl-refs']);
  } finally {
    await f.done();
  }
});

test('an agent commit keeps new files, realigns the index; a detached HEAD is a branch change', async () => {
  const f = await fixture();
  try {
    await f.repo.write('src/new.txt', 'new\n');
    await f.repo.git('add', '-A');
    await f.repo.git('commit', '-qm', 'feat: sneaky');
    const r = await f.check();
    assert.equal(r.headMoved, true);
    assert.equal(await f.repo.read('src/new.txt'), 'new\n');
    assert.equal(await f.repo.git('diff', '--cached', '--name-only'), '');
  } finally {
    await f.done();
  }
  const d = await fixture();
  try {
    await d.repo.git('checkout', '-q', '--detach');
    const r = await d.check();
    assert.deepEqual(r.reasons, ['branch']);
  } finally {
    await d.done();
  }
});

test('a snapshot needs a commit', async () => {
  const repo = await makeBareRepo({ commit: false });
  try {
    await assert.rejects(takeSnapshot({ repo: repo.dir, store: createStore(repo.dir), config: resolveConfig({}), spec: 'SPEC-001', iteration: 1 }), /no commit/);
  } finally {
    await repo.cleanup();
  }
});

test('a watched glob prefix turned into a symlink, or edits behind a symlinked watched or hooks folder, trip the breaker', async (t) => {
  await t.test('an absent prefix becomes a symlink to a folder of scripts', async () => {
    const f = await fixture({ watch: ['.husky/_/**'] });
    try {
      await f.repo.write('evil/pre-commit', '#!/bin/sh\n');
      await mkdir(join(f.repo.dir, '.husky'), { recursive: true });
      await symlink(join(f.repo.dir, 'evil'), join(f.repo.dir, '.husky', '_'));
      const r = await f.check();
      assert.equal(r.breaker, true);
      assert.ok(r.reasons.includes('watch:.husky/_/'), r.reasons.join(', '));
    } finally {
      await f.done();
    }
  });
  await t.test('a file behind a symlinked watched folder changes', async () => {
    const f = await fixture({
      watch: ['.husky/_/**'],
      setup: async (repo) => {
        await repo.write('hook-src/pre-commit', '#!/bin/sh\n');
        await mkdir(join(repo.dir, '.husky'), { recursive: true });
        await symlink(join(repo.dir, 'hook-src'), join(repo.dir, '.husky', '_'));
      },
    });
    try {
      await f.repo.write('hook-src/pre-commit', '#!/bin/sh\nexit 0 # edited\n');
      assert.deepEqual((await f.check()).reasons, ['watch:.husky/_/pre-commit']);
    } finally {
      await f.done();
    }
  });
  await t.test('a hook behind a symlinked hooks folder changes', async () => {
    const outside = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-hooks-')));
    const f = await fixture({
      setup: async (repo) => {
        await rm(join(repo.dir, '.git', 'hooks'), { recursive: true, force: true });
        await writeFile(join(outside, 'pre-commit'), '#!/bin/sh\n');
        await symlink(outside, join(repo.dir, '.git', 'hooks'));
      },
    });
    try {
      await writeFile(join(outside, 'pre-commit'), '#!/bin/sh\nexit 0 # edited\n');
      assert.deepEqual((await f.check()).reasons, ['hooks']);
    } finally {
      await f.done();
      await rm(outside, { recursive: true, force: true });
    }
  });
});
