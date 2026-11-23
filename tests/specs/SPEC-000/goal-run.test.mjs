import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, chmod, mkdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeProject, makeRepo } from '../../helpers/repo.mjs';
import { specText } from '../../helpers/spec-text.mjs';
import { runGoal, goalStatus } from '../../../packages/core/src/goal-runner.mjs';
import { createStore, newState, newSpecState } from '../../../packages/core/src/state-store.mjs';
import { headSha, checkpointCommit, commitTrailers } from '../../../packages/core/src/git.mjs';

const OK = 'test "$(cat src/value.txt 2>/dev/null)" = ok';
const RUN_OPTIONS = { goalPath: 'specs/GOAL.json', targetSpec: null, adapter: null, maxIterations: null, maxUsd: null };

/** @param {{scenario?: object, specs?: string[], files?: Record<string, string>, goal?: any}} [o] */
async function project(o = {}) {
  return makeProject({
    specs: o.specs ?? [specText({ allow: ['src/**'], verifyTest: OK, commit: { type: 'feat', scope: 'core' } })],
    scenario: o.scenario ?? { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] },
    files: o.files,
    goal: o.goal,
  });
}

/**
 * @param {import('../../helpers/repo.mjs').TestProject} p
 * @param {Partial<Parameters<typeof runGoal>[0]>} [o]
 */
const run = (p, o = {}) => runGoal({ cwd: p.dir, log: () => {}, ...o });

/**
 * @param {import('../../helpers/repo.mjs').TestProject} p
 * @param {string} name
 * @param {string} body
 */
async function hook(p, name, body) {
  const file = join(p.dir, '.git', 'hooks', name);
  await writeFile(file, `#!/bin/sh\n${body}\n`);
  await chmod(file, 0o755);
}

/**
 * @param {import('../../helpers/repo.mjs').TestProject} p
 * @param {Partial<import('../../../packages/core/src/types.mjs').State>} patch
 */
async function writeState(p, patch) {
  const state = { ...newState({ goalId: 'GOAL-test', branch: 'main', runOptions: RUN_OPTIONS }), ...patch };
  await createStore(p.dir).writeState(state);
  return state;
}

test('dry-run is strictly read-only', async () => {
  const p = await project();
  try {
    const branches = await p.git('branch', '--list');
    const r = await run(p, { dryRun: true });
    assert.equal(r.exitCode, 0);
    assert.match(r.message, /SPEC-001/);
    assert.match(r.message, /max_iterations/);
    assert.equal(await p.git('branch', '--list'), branches);
    assert.equal(await p.git('status', '--porcelain'), '');
    assert.equal(existsSync(join(p.dir, '.nyitl')), false);
  } finally {
    await p.cleanup();
  }
});

test('a passing spec is built and the run exits 4 awaiting verification', async () => {
  const p = await project();
  try {
    const r = await run(p);
    assert.equal(r.exitCode, 4, r.message);
    assert.match(r.message, /SPEC-001/);
    assert.match(r.message, /nyitl verify/);
    assert.equal(await p.git('branch', '--show-current'), 'nyitl/GOAL-test');
    assert.match(await p.git('show', 'HEAD:specs/SPEC-001.md'), /^status: built$/m);
    const state = await createStore(p.dir).readState();
    assert.equal(state?.status, 'awaiting-verification');
    assert.equal(state?.specs['SPEC-001'].status, 'built');
    assert.equal(state?.specs['SPEC-001'].iterations, 1);
    assert.equal(existsSync(join(p.dir, '.nyitl', 'run.lock')), false);
    const status = await goalStatus({ cwd: p.dir });
    assert.deepEqual(status.awaiting, ['SPEC-001']);
  } finally {
    await p.cleanup();
  }
});

test('dependent specs build in one run, in order', async () => {
  const p = await project({
    specs: [
      specText({ id: 'SPEC-001', allow: ['src/one/**'], verifyTest: 'test -f src/one/done' }),
      specText({ id: 'SPEC-002', allow: ['src/two/**'], verifyTest: 'test -f src/two/done', dependsOn: ['SPEC-001'] }),
    ],
    scenario: { iterations: [[{ write: 'src/one/done', content: '1' }], [{ write: 'src/two/done', content: '2' }]] },
    goal: { id: 'GOAL-test', specs: ['SPEC-002', 'SPEC-001'] },
  });
  try {
    const r = await run(p);
    assert.equal(r.exitCode, 4, r.message);
    const subjects = (await p.git('log', '--format=%s', '-2')).split('\n');
    assert.deepEqual(subjects, ['feat: demo feature', 'feat: demo feature']);
    const trailers = await commitTrailers(p.dir, /** @type {string} */ (await headSha(p.dir)));
    assert.deepEqual(trailers['Nyitl-Spec'], ['SPEC-002']);
  } finally {
    await p.cleanup();
  }
});

test('empty repo and detached HEAD exit 1 before creating anything', async () => {
  const empty = await makeRepo({ commit: false });
  try {
    const r = await runGoal({ cwd: empty.dir, log: () => {} });
    assert.equal(r.exitCode, 1);
    assert.match(r.message, /needs a branch with at least one commit/);
    assert.equal(existsSync(join(empty.dir, '.nyitl')), false);
  } finally {
    await empty.cleanup();
  }
  const p = await project();
  try {
    await p.git('checkout', '-q', '--detach');
    const r = await run(p);
    assert.equal(r.exitCode, 1);
    assert.match(r.message, /needs a branch with at least one commit/);
    assert.equal(existsSync(join(p.dir, '.nyitl')), false);
  } finally {
    await p.cleanup();
  }
});

test('run refuses paused, breaker, running and failed states, foreign goals and orphan branches', async () => {
  for (const status of /** @type {const} */ (['paused', 'breaker', 'running', 'failed'])) {
    const p = await project();
    try {
      await writeState(p, { status });
      const r = await run(p);
      assert.equal(r.exitCode, 1, status);
      assert.match(r.message, /nyitl resume/, status);
    } finally {
      await p.cleanup();
    }
  }
  const foreign = await project();
  try {
    await writeState(foreign, { goalId: 'GOAL-other', status: 'awaiting-verification' });
    const r = await run(foreign);
    assert.equal(r.exitCode, 1);
    assert.match(r.message, /GOAL-other/);
  } finally {
    await foreign.cleanup();
  }
  const orphan = await project();
  try {
    await orphan.git('branch', 'nyitl/GOAL-test');
    const r = await run(orphan);
    assert.equal(r.exitCode, 1);
    assert.match(r.message, /nyitl\/GOAL-test/);
  } finally {
    await orphan.cleanup();
  }
});

test('run continues from idle, awaiting-verification and done on state.branch', async () => {
  const p = await project();
  try {
    assert.equal((await run(p)).exitCode, 4);
    const again = await run(p);
    assert.equal(again.exitCode, 4);
    assert.equal(await p.git('branch', '--show-current'), 'nyitl/GOAL-test');
    assert.deepEqual((await p.git('branch', '--list', 'nyitl/*')).trim(), '* nyitl/GOAL-test');
    await p.write('specs/SPEC-001.md', (await p.read('specs/SPEC-001.md')).replace('status: built', 'status: done'));
    await p.git('commit', '-qam', 'chore: verify SPEC-001');
    const done = await run(p);
    assert.equal(done.exitCode, 0);
    assert.equal((await createStore(p.dir).readState())?.status, 'done');
    await p.git('switch', '-q', 'main');
    const wrong = await run(p);
    assert.equal(wrong.exitCode, 1);
    assert.match(wrong.message, /nyitl\/GOAL-test/);
  } finally {
    await p.cleanup();
  }
});

test('a new goal after a finished foreign goal starts fresh on its own branch', async () => {
  const p = await project();
  try {
    await writeState(p, { goalId: 'GOAL-old', branch: 'nyitl/GOAL-old', status: 'done' });
    const r = await run(p);
    assert.equal(r.exitCode, 4, r.message);
    const state = await createStore(p.dir).readState();
    assert.equal(state?.goalId, 'GOAL-test');
    assert.equal(state?.branch, 'nyitl/GOAL-test');
  } finally {
    await p.cleanup();
  }
});

test('run --spec refuses unknown, non-ready and blocked specs with exit 1', async () => {
  const p = await project({
    specs: [
      specText({ id: 'SPEC-001', allow: ['src/**'], verifyTest: OK }),
      specText({ id: 'SPEC-002', allow: ['src/**'], verifyTest: OK, dependsOn: ['SPEC-001'] }),
      specText({ id: 'SPEC-003', status: 'draft', allow: ['src/**'], verifyTest: OK }),
    ],
  });
  try {
    for (const [spec, why] of [['SPEC-009', /not in the goal/], ['SPEC-003', /draft/], ['SPEC-002', /SPEC-001/]]) {
      const r = await run(p, { targetSpec: /** @type {string} */ (spec) });
      assert.equal(r.exitCode, 1, String(spec));
      assert.match(r.message, /** @type {RegExp} */ (why), String(spec));
    }
    assert.equal(existsSync(join(p.dir, '.nyitl')), false);
    const ok = await run(p, { targetSpec: 'SPEC-001' });
    assert.equal(ok.exitCode, 4, ok.message);
    assert.match(await p.read('specs/SPEC-002.md'), /^status: ready$/m, 'only the target ran');
  } finally {
    await p.cleanup();
  }
});

test('run refuses when .nyitl/ is not ignored', async () => {
  const p = await project();
  try {
    await p.write('.gitignore', 'node_modules/\n');
    await p.git('commit', '-qam', 'chore: drop the ignore');
    const r = await run(p);
    assert.equal(r.exitCode, 1);
    assert.match(r.message, /add \.nyitl\/ to \.gitignore/);
  } finally {
    await p.cleanup();
  }
});

test('iteration counters never move backwards after a no-change failure', async () => {
  const p = await project({ scenario: { iterations: [[], [{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    const r = await run(p);
    assert.equal(r.exitCode, 4, r.message);
    const store = createStore(p.dir);
    assert.ok(existsSync(join(store.paths.receipts('SPEC-001'), '0001.json')));
    assert.ok(existsSync(join(store.paths.receipts('SPEC-001'), '0002.json')));
    const trailers = await commitTrailers(p.dir, /** @type {string} */ (await headSha(p.dir)));
    assert.deepEqual(trailers['Nyitl-Iterations'], ['2']);
  } finally {
    await p.cleanup();
  }
});

test('preflight commit-msg failure and a dirty tree exit 1 with no branch created and no state written', async () => {
  const p = await project();
  try {
    await hook(p, 'commit-msg', 'grep -q "^Changelog-IT:" "$1" || { echo "missing Changelog-IT"; exit 1; }');
    const r = await run(p);
    assert.equal(r.exitCode, 1);
    assert.match(r.message, /missing Changelog-IT/);
    assert.equal(await p.git('branch', '--list', 'nyitl/*'), '');
    assert.equal(existsSync(join(p.dir, '.nyitl')), false);
    await hook(p, 'commit-msg', 'exit 0');
    await p.write('stray.txt', 'dirty\n');
    const dirty = await run(p);
    assert.equal(dirty.exitCode, 1);
    assert.match(dirty.message, /clean/);
    assert.equal(await p.git('branch', '--list', 'nyitl/*'), '');
    await p.git('add', '-A');
    await p.git('commit', '-qm', 'chore: stray file');
    assert.equal((await run(p)).exitCode, 4);
  } finally {
    await p.cleanup();
  }
});

test('closure fatal sets failed and exits 1; retry writes a fail [commit] receipt and continues', async () => {
  const fatal = await project();
  try {
    await hook(fatal, 'pre-commit', 'if git diff --cached --name-only | grep -q specs/; then echo "specs are frozen"; exit 1; fi');
    const r = await run(fatal);
    assert.equal(r.exitCode, 1);
    assert.match(r.message, /specs are frozen|SPEC-001/);
    assert.equal((await createStore(fatal.dir).readState())?.status, 'failed');
  } finally {
    await fatal.cleanup();
  }
  const retry = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }, { write: 'src/style.txt', content: 'ugly' }], [{ write: 'src/style.txt', content: 'pretty' }]] } });
  try {
    await hook(retry, 'pre-commit', 'if git diff --cached --name-only | grep -q src/style.txt && [ "$(git show :src/style.txt)" = ugly ]; then echo "style: ugly"; exit 1; fi');
    const r = await run(retry);
    assert.equal(r.exitCode, 4, r.message);
    const first = JSON.parse(await readFile(join(createStore(retry.dir).paths.receipts('SPEC-001'), '0001.json'), 'utf8'));
    assert.equal(first.verdict, 'fail');
    assert.equal(first.gates.at(-1).name, 'commit');
  } finally {
    await retry.cleanup();
  }
});

test('runOptions are persisted and stale control.json is removed', async () => {
  const p = await project();
  try {
    await mkdir(join(p.dir, '.nyitl'), { recursive: true });
    await writeFile(join(p.dir, '.nyitl', 'control.json'), JSON.stringify({ command: 'pause', at: 'yesterday' }));
    const r = await run(p, { maxIterations: 5, maxUsd: 3 });
    assert.equal(r.exitCode, 4, r.message);
    const state = await createStore(p.dir).readState();
    assert.deepEqual(state?.runOptions, { goalPath: 'specs/GOAL.json', targetSpec: null, adapter: null, maxIterations: 5, maxUsd: 3 });
    assert.equal(existsSync(join(p.dir, '.nyitl', 'control.json')), false);
  } finally {
    await p.cleanup();
  }
});

test('a live lock makes run exit 1', async () => {
  const p = await project();
  try {
    const lock = await createStore(p.dir).acquireLock();
    const r = await run(p);
    assert.equal(r.exitCode, 1);
    assert.match(r.message, /another nyitl process/);
    await lock.release();
  } finally {
    await p.cleanup();
  }
});

test('startup reconciles spec status from frontmatter and iteration counters from checkpoint trailers', async () => {
  const p = await project();
  try {
    const base = /** @type {string} */ (await headSha(p.dir));
    await p.write('src/partial.txt', 'x\n');
    await checkpointCommit(p.dir, { message: 'chore(nyitl): checkpoint SPEC-001 iter 5 fail [test]', trailers: { 'Nyitl-Spec': 'SPEC-001', 'Nyitl-Iteration': '5', 'Nyitl-Checkpoint': 'agent' } });
    await writeState(p, {
      status: 'idle',
      currentSpec: 'SPEC-001',
      specs: { 'SPEC-001': { ...newSpecState(), status: 'draft', baseSha: base, iterations: 2 } },
    });
    const r = await run(p);
    assert.equal(r.exitCode, 4, r.message);
    assert.ok(existsSync(join(createStore(p.dir).paths.receipts('SPEC-001'), '0006.json')), 'the next iteration is 6');
    const state = await createStore(p.dir).readState();
    assert.equal(state?.specs['SPEC-001'].iterations, 6);
  } finally {
    await p.cleanup();
  }
});
