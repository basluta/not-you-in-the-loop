import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, chmod, mkdir, readFile } from 'node:fs/promises';
import { existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeProject, makeRepo } from '../../helpers/repo.mjs';
import { specText } from '../../helpers/spec-text.mjs';
import { runGoal, goalStatus, applyUsage } from '../../../packages/core/src/goal-runner.mjs';
import { sharedStartup } from '../../../packages/core/src/startup.mjs';
import { resolveConfig } from '../../../packages/core/src/config.mjs';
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
    assert.match(r.message, /SPEC-001/);
    assert.match(r.message, /specs are frozen/);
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

test('startup never moves counters backwards and reconciles non-active specs from frontmatter', async () => {
  const p = await project({
    specs: [
      specText({ id: 'SPEC-001', allow: ['src/**'], verifyTest: OK }),
      specText({ id: 'SPEC-002', status: 'draft', allow: ['src/**'], verifyTest: OK }),
    ],
  });
  try {
    const base = /** @type {string} */ (await headSha(p.dir));
    await p.write('src/partial.txt', 'x\n');
    await checkpointCommit(p.dir, { message: 'chore(nyitl): checkpoint SPEC-001 iter 1 fail [test]', trailers: { 'Nyitl-Spec': 'SPEC-001', 'Nyitl-Iteration': '1', 'Nyitl-Checkpoint': 'agent' } });
    await writeState(p, {
      status: 'idle',
      currentSpec: 'SPEC-001',
      specs: { 'SPEC-001': { ...newSpecState(), baseSha: base, iterations: 3 }, 'SPEC-002': { ...newSpecState(), status: 'ready' } },
    });
    const r = await run(p);
    assert.equal(r.exitCode, 4, r.message);
    assert.ok(existsSync(join(createStore(p.dir).paths.receipts('SPEC-001'), '0004.json')));
    const state = await createStore(p.dir).readState();
    assert.equal(state?.specs['SPEC-001'].iterations, 4);
    assert.equal(state?.specs['SPEC-002'].status, 'draft');
    assert.equal(state?.specs['SPEC-002'].iterations, 0);
  } finally {
    await p.cleanup();
  }
});

test('iteration counters come only from this spec, inside its current range', async () => {
  const p = await project();
  try {
    // An earlier round's checkpoint at the base, and another spec's checkpoint inside the range.
    await p.write('src/round-one.txt', 'x\n');
    const base = /** @type {string} */ (await checkpointCommit(p.dir, { message: 'chore(nyitl): checkpoint SPEC-001 iter 9 fail [test]', trailers: { 'Nyitl-Spec': 'SPEC-001', 'Nyitl-Iteration': '9', 'Nyitl-Checkpoint': 'agent' } }));
    await p.write('src/round-two.txt', 'x\n');
    await checkpointCommit(p.dir, { message: 'chore(nyitl): checkpoint SPEC-001 iter 4 fail [test]', trailers: { 'Nyitl-Spec': 'SPEC-001', 'Nyitl-Iteration': '4', 'Nyitl-Checkpoint': 'agent' } });
    await p.write('src/other.txt', 'x\n');
    await checkpointCommit(p.dir, { message: 'chore(nyitl): checkpoint SPEC-002 iter 8 fail [test]', trailers: { 'Nyitl-Spec': 'SPEC-002', 'Nyitl-Iteration': '8', 'Nyitl-Checkpoint': 'agent' } });
    await writeState(p, {
      status: 'idle',
      currentSpec: 'SPEC-001',
      specs: { 'SPEC-001': { ...newSpecState(), baseSha: base, iterations: 2 } },
    });
    const r = await run(p);
    assert.equal(r.exitCode, 4, r.message);
    assert.equal((await createStore(p.dir).readState())?.specs['SPEC-001'].iterations, 5);
    assert.ok(existsSync(join(createStore(p.dir).paths.receipts('SPEC-001'), '0005.json')), 'the next iteration is 5: after iter 4, not after 8 or 9');
  } finally {
    await p.cleanup();
  }
});

test('run refuses while a git merge is in progress, even on a clean tree', async () => {
  const p = await project();
  try {
    // An unfinished `git merge --no-commit` whose changes are already in HEAD leaves only this file.
    await writeFile(join(p.dir, '.git', 'MERGE_HEAD'), `${await headSha(p.dir)}\n`);
    const r = await run(p);
    assert.equal(r.exitCode, 1, r.message);
    assert.match(r.message, /git operation is in progress \(MERGE_HEAD\): finish or abort it/);
    assert.equal(existsSync(join(p.dir, '.nyitl', 'state.json')), false);
    assert.equal(await p.git('branch', '--list', 'nyitl/*'), '');
    // The usual merge leaves staged changes too: the advice is about the merge, not "commit or stash".
    await p.write('src/merged.txt', 'from the other branch\n');
    await p.git('add', 'src/merged.txt');
    const dirty = await run(p);
    assert.equal(dirty.exitCode, 1);
    assert.match(dirty.message, /git operation is in progress \(MERGE_HEAD\)/);
    assert.equal(existsSync(join(p.dir, '.nyitl', 'state.json')), false);
  } finally {
    await p.cleanup();
  }
});

test('a git operation that starts while run takes the lock is still refused', async () => {
  const p = await project();
  try {
    await writeState(p, { status: 'idle', verifying: { spec: 'SPEC-001', round: 1, verdict: 'pass', note: '', by: 'A <a@x>', reopened: [], preVerifyHead: 'x' } });
    // The pending verdict's reconciliation is the window: a merge begins during it.
    /** @type {import('../../../packages/core/src/startup.mjs').ReconcileVerifying} */
    const reconcileVerifying = async ({ store, state }) => {
      state.verifying = null;
      await store.writeState(state);
      writeFileSync(join(p.dir, '.git', 'MERGE_HEAD'), `${await headSha(p.dir)}\n`);
      return 'rolledBack';
    };
    const r = await run(p, { deps: { reconcileVerifying } });
    assert.equal(r.exitCode, 1, r.message);
    assert.match(r.message, /git operation is in progress \(MERGE_HEAD\)/);
    assert.equal(await p.git('branch', '--list', 'nyitl/*'), '');
  } finally {
    await p.cleanup();
  }
});

test('a goal with nothing runnable ends idle with exit 0 and says why', async () => {
  for (const specs of [
    [specText({ id: 'SPEC-001', status: 'draft', allow: ['src/**'] })],
    [specText({ id: 'SPEC-001', status: 'draft', allow: ['src/a/**'] }), specText({ id: 'SPEC-002', allow: ['src/b/**'], dependsOn: ['SPEC-001'] })],
  ]) {
    const p = await project({ specs });
    try {
      const r = await run(p);
      assert.equal(r.exitCode, 0, r.message);
      assert.match(r.message, /SPEC-001 is draft/);
      const s = await createStore(p.dir).readState();
      assert.equal(s?.status, 'idle');
      assert.ok(Object.values(s?.specs ?? {}).every((sp) => sp.iterations === 0), 'nothing ran');
    } finally {
      await p.cleanup();
    }
  }
});

test('a stale currentSpec is not run, and --spec cannot jump over an in-progress spec', async () => {
  const p = await project({
    specs: [
      specText({ id: 'SPEC-001', status: 'built', allow: ['src/**'], verifyTest: OK }),
      specText({ id: 'SPEC-002', allow: ['src/**'], verifyTest: OK }),
      specText({ id: 'SPEC-003', allow: ['src/**'], verifyTest: OK }),
    ],
  });
  try {
    await writeState(p, { status: 'idle', currentSpec: 'SPEC-002', specs: { 'SPEC-002': { ...newSpecState(), baseSha: await headSha(p.dir) } } });
    const jump = await run(p, { targetSpec: 'SPEC-003' });
    assert.equal(jump.exitCode, 1);
    assert.match(jump.message, /SPEC-002 is in progress/);
    await writeState(p, { status: 'idle', currentSpec: 'SPEC-001' });
    const r = await run(p, { targetSpec: 'SPEC-002' });
    assert.equal(r.exitCode, 4, r.message);
    assert.match(await p.read('specs/SPEC-002.md'), /^status: built$/m);
    assert.match(await p.read('specs/SPEC-003.md'), /^status: ready$/m);
  } finally {
    await p.cleanup();
  }
});

test('a live lock wins over the state it guards', async () => {
  const p = await project();
  try {
    await writeState(p, { status: 'running' });
    const lock = await createStore(p.dir).acquireLock();
    const r = await run(p);
    assert.equal(r.exitCode, 1);
    assert.match(r.message, /another nyitl process/);
    await lock.release();
  } finally {
    await p.cleanup();
  }
});

test('run continues on state.branch from idle and from done', async () => {
  for (const status of /** @type {const} */ (['idle', 'done', 'awaiting-verification'])) {
    const p = await project();
    try {
      await writeState(p, { status });
      const r = await run(p);
      assert.equal(r.exitCode, 4, `${status}: ${r.message}`);
      assert.equal(await p.git('branch', '--show-current'), 'main', status);
      assert.equal(await p.git('branch', '--list', 'nyitl/*'), '', status);
    } finally {
      await p.cleanup();
    }
  }
});

test('applyUsage adds known figures and counts unknown ones', () => {
  const s = newState({ goalId: 'G', branch: 'b', runOptions: RUN_OPTIONS });
  s.specs['SPEC-001'] = newSpecState();
  applyUsage(s, 'SPEC-001', { tokens: 100, costUsd: 0.5 });
  applyUsage(s, 'SPEC-001', { tokens: null, costUsd: 0.25 });
  applyUsage(s, 'SPEC-001', { tokens: 50, costUsd: null });
  assert.deepEqual(
    { iterations: s.specs['SPEC-001'].iterations, tokens: s.specs['SPEC-001'].tokens, costUsd: s.specs['SPEC-001'].costUsd, nulls: s.specs['SPEC-001'].roundNullUsage },
    { iterations: 3, tokens: 150, costUsd: 0.75, nulls: { tokens: 1, costUsd: 1 } },
  );
  assert.deepEqual(s.totals, { iterations: 3, tokens: 150, costUsd: 0.75 });
});

test('applyUsage also counts unknown and partial figures for the whole spec, past a new round', () => {
  const s = newState({ goalId: 'G', branch: 'b', runOptions: RUN_OPTIONS });
  s.specs['SPEC-001'] = newSpecState();
  applyUsage(s, 'SPEC-001', { tokens: null, costUsd: null });
  // A new round resets only the round counters (verification's reopen).
  Object.assign(s.specs['SPEC-001'], { roundNullUsage: { tokens: 0, costUsd: 0 }, roundPartialUsage: { tokens: 0, costUsd: 0 } });
  applyUsage(s, 'SPEC-001', { tokens: 10, costUsd: 0.1, partial: { tokens: true, costUsd: false } });
  const sp = s.specs['SPEC-001'];
  assert.deepEqual([sp.roundNullUsage, sp.roundPartialUsage], [{ tokens: 0, costUsd: 0 }, { tokens: 1, costUsd: 0 }]);
  assert.deepEqual([sp.nullUsage, sp.partialUsage], [{ tokens: 1, costUsd: 1 }, { tokens: 1, costUsd: 0 }]);
});

test('sharedStartup reconciles a pending verdict, re-reads state and releases the lock on error', async () => {
  const p = await project();
  try {
    const store = createStore(p.dir);
    const config = resolveConfig({});
    await writeState(p, { status: 'awaiting-verification', verifying: { spec: 'SPEC-001', round: 1, verdict: 'pass', note: '', by: 'A <a@x>', reopened: [], preVerifyHead: 'x' } });
    /** @type {string[]} */
    const lines = [];
    const ok = await sharedStartup({
      repo: p.dir, store, config, log: (l) => lines.push(l),
      deps: { reconcileVerifying: async ({ state }) => { state.verifying = null; await store.writeState(state); return 'rolledBack'; } },
    });
    assert.equal(ok.state?.verifying, null);
    assert.ok(lines.some((l) => /SPEC-001/.test(l) && /rolledBack/.test(l)));
    await ok.release();
    await writeState(p, { status: 'idle', verifying: { spec: 'SPEC-001', round: 1, verdict: 'pass', note: '', by: 'A <a@x>', reopened: [], preVerifyHead: 'x' } });
    await assert.rejects(sharedStartup({ repo: p.dir, store, config, deps: { reconcileVerifying: async () => { throw new Error('boom'); } } }), /boom/);
    assert.equal(existsSync(store.paths.lock), false, 'the lock is released');
    await writeFile(store.paths.lock, JSON.stringify({ pid: 2147483646, startedAt: 'old' }));
    const stale = /** @type {string[]} */ ([]);
    const taken = await sharedStartup({ repo: p.dir, store, config, log: (l) => stale.push(l), deps: { reconcileVerifying: async () => 'none' } });
    assert.equal(taken.staleTakeover, true);
    assert.ok(stale.some((l) => /stale/.test(l)));
    await taken.release();
  } finally {
    await p.cleanup();
  }
});

test('a tree dirtied between iterations fails the run', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'no' }], [{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    const r = await runGoal({
      cwd: p.dir,
      log: (l) => {
        if (/iteration 1: fail/.test(l)) writeFileSync(join(p.dir, 'intruder.txt'), 'x');
      },
    });
    assert.equal(r.exitCode, 1);
    assert.match(r.message, /changed outside the loop/);
    assert.equal((await createStore(p.dir).readState())?.status, 'failed');
  } finally {
    await p.cleanup();
  }
});

test('goalStatus reports blocked specs, works without state and outside a repository', async () => {
  const p = await project({ specs: [specText({ id: 'SPEC-001', status: 'draft', allow: ['src/**'] })] });
  try {
    const st = await goalStatus({ cwd: p.dir });
    assert.equal(st.state, null);
    assert.deepEqual(st.blocked, ['SPEC-001 is draft']);
    const outside = await goalStatus({ cwd: tmpdir() });
    assert.deepEqual(outside, { state: null, awaiting: [], blocked: [] });
  } finally {
    await p.cleanup();
  }
});

test('an explicit goal path works from a subdirectory; unknown adapters and *.json ignores are refused early', async () => {
  const p = await project();
  try {
    await mkdir(join(p.dir, 'src', 'deep'), { recursive: true });
    const unknown = await runGoal({ cwd: join(p.dir, 'src', 'deep'), goalPath: '../../specs/GOAL.json', adapter: 'gpt', log: () => {} });
    assert.equal(unknown.exitCode, 1);
    assert.match(unknown.message, /unknown adapter/);
    assert.equal(existsSync(join(p.dir, '.nyitl')), false);
    assert.equal(await p.git('branch', '--list', 'nyitl/*'), '');
    const r = await runGoal({ cwd: join(p.dir, 'src', 'deep'), goalPath: '../../specs/GOAL.json', log: () => {} });
    assert.equal(r.exitCode, 4, r.message);
    assert.equal((await createStore(p.dir).readState())?.runOptions.goalPath, 'specs/GOAL.json');
  } finally {
    await p.cleanup();
  }
  const q = await project();
  try {
    await q.write('.gitignore', '*.json\n');
    await q.git('commit', '-qam', 'chore: ignore json only');
    const r = await run(q);
    assert.equal(r.exitCode, 1);
    assert.match(r.message, /add \.nyitl\/ to \.gitignore/);
  } finally {
    await q.cleanup();
  }
});

test('dry-run reports a failing preflight and still exits 0', async () => {
  const p = await project();
  try {
    await hook(p, 'commit-msg', 'echo "rejected"; exit 1');
    const r = await run(p, { dryRun: true });
    assert.equal(r.exitCode, 0);
    assert.match(r.message, /preflight SPEC-001: commit-msg rejects/);
  } finally {
    await p.cleanup();
  }
});

test('a branch switch before the next spec starts never records its baseSha', async () => {
  const p = await project({
    specs: [
      specText({ id: 'SPEC-001', allow: ['src/one/**'], verifyTest: 'test -f src/one/done' }),
      specText({ id: 'SPEC-002', allow: ['src/two/**'], verifyTest: 'test -f src/two/done' }),
    ],
    scenario: { iterations: [[{ write: 'src/one/done', content: '1' }], [{ write: 'src/two/done', content: '2' }]] },
  });
  try {
    const { execFileSync } = await import('node:child_process');
    const r = await runGoal({
      cwd: p.dir,
      log: (l) => {
        if (/SPEC-001: built/.test(l)) execFileSync('git', ['switch', '-q', '-c', 'elsewhere'], { cwd: p.dir });
      },
    });
    assert.equal(r.exitCode, 1);
    const state = await createStore(p.dir).readState();
    assert.equal(state?.specs['SPEC-002']?.baseSha ?? null, null);
  } finally {
    await p.cleanup();
  }
});

test('a gate cost next to an unknown builder cost is partial in the trailers and the log', async () => {
  const p = await project();
  try {
    /** @type {import('../../../packages/core/src/types.mjs').Gate} */
    const auditorGate = { name: 'auditor', run: async () => ({ status: 'pass', details: 'spy', usage: { inputTokens: 10, outputTokens: 5, cacheTokens: null, costUsd: 0.01 } }) };
    const lines = /** @type {string[]} */ ([]);
    const r = await runGoal({ cwd: p.dir, log: (l) => lines.push(l), deps: { auditorGate } });
    assert.equal(r.exitCode, 4, r.message);
    const t = await commitTrailers(p.dir, 'HEAD');
    assert.deepEqual([t['Nyitl-Tokens'], t['Nyitl-Cost-USD']], [['15 (partial)'], ['0.01 (partial)']]);
    assert.ok(lines.some((l) => /usage partly unknown for SPEC-001 iteration 1/.test(l)), lines.join('\n'));
    const s = /** @type {import('../../../packages/core/src/types.mjs').State} */ (await createStore(p.dir).readState());
    assert.deepEqual([s.specs['SPEC-001'].tokens, s.specs['SPEC-001'].costUsd], [15, 0.01], 'budgets count the known part');
  } finally {
    await p.cleanup();
  }
});

test('a tamper breaker after the custom gates records the failed side-effects entry', async () => {
  const p = await project();
  try {
    const config = await readFile(join(p.dir, 'nyitl.config.mjs'), 'utf8');
    const gate = "gates: [{ name: 'custom', async run(ctx) { execFileSync('git', ['config', 'nyitl.probe', 'tampered'], { cwd: ctx.repoRoot }); return { status: 'pass', details: 'ok' }; } }]";
    await writeFile(join(p.dir, 'nyitl.config.mjs'), `import { execFileSync } from 'node:child_process';\n${config.replace(/\n};\s*$/, `,\n  ${gate}\n};\n`)}`);
    await p.git('commit', '-qam', 'chore: a custom gate');
    const r = await run(p);
    assert.equal(r.exitCode, 2, r.message);
    const receipt = JSON.parse(await readFile(join(createStore(p.dir).paths.receipts('SPEC-001'), '0001.json'), 'utf8'));
    assert.equal(receipt.verdict, 'breaker');
    const effects = receipt.gates.find((/** @type {{name: string}} */ g) => g.name === 'verify-side-effects');
    assert.equal(effects.status, 'fail');
    assert.match(effects.details, /after the custom gates: tampering during verify: git-config/);
  } finally {
    await p.cleanup();
  }
});
