import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, chmod, readFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeProject } from '../../helpers/repo.mjs';
import { specText } from '../../helpers/spec-text.mjs';
import { closeSpec, reconcileClosing, preflightCommitMsg, squashBase, signArgs } from '../../../packages/core/src/closure.mjs';
import { loadConfig } from '../../../packages/core/src/config.mjs';
import { loadSpecIndex } from '../../../packages/core/src/spec-index.mjs';
import { createStore, newState, newSpecState } from '../../../packages/core/src/state-store.mjs';
import { headSha, checkpointCommit, commitTrailers, isClean } from '../../../packages/core/src/git.mjs';

/**
 * @param {string} iteration
 * @returns {import('../../../packages/core/src/types.mjs').Receipt}
 */
const passingReceipt = (iteration) => ({
  spec: 'SPEC-001', round: 1, iteration: Number(iteration), startedAt: 't0', endedAt: 't1',
  builder: { adapter: 'command', exitCode: 0, timedOut: false, usage: { inputTokens: null, outputTokens: null, cacheTokens: null, costUsd: null } },
  diff: { files: [], insertions: 0, deletions: 0, treeHash: 'x' },
  violations: [],
  gates: [{ name: 'scope', status: 'pass', details: 'ok', outputTail: '', usage: null }],
  failureSignature: null, verdict: 'pass', checkpoint: null, warnings: [],
});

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
 * A project with SPEC-001 ready, one agent checkpoint (iteration 1) and a
 * dirty tree from a passing iteration 2.
 * @param {{handCommit?: boolean, configSource?: object, specOptions?: Parameters<typeof specText>[0]}} [o]
 */
async function closable(o = {}) {
  const p = await makeProject({
    specs: [specText({ allow: ['src/**'], commit: { type: 'feat', scope: 'core' }, ...o.specOptions })],
    scenario: { iterations: [[]] },
    config: o.configSource,
  });
  const base = /** @type {string} */ (await headSha(p.dir));
  await p.write('src/one.txt', 'iteration 1\n');
  await checkpointCommit(p.dir, { message: 'chore(nyitl): checkpoint SPEC-001 iter 1 fail [test]', trailers: { 'Nyitl-Spec': 'SPEC-001', 'Nyitl-Iteration': '1', 'Nyitl-Checkpoint': 'agent' } });
  let hand = null;
  if (o.handCommit) {
    await p.write('src/hand.txt', 'human\n');
    await p.git('add', '-A');
    await p.git('commit', '-qm', 'fix: a human fix during pause');
    hand = await headSha(p.dir);
  }
  await p.write('src/two.txt', 'iteration 2\n');
  const store = createStore(p.dir);
  const state = newState({ goalId: 'GOAL-test', branch: 'main', runOptions: { goalPath: 'specs/GOAL.json', targetSpec: null, adapter: null, maxIterations: null, maxUsd: null } });
  state.currentSpec = 'SPEC-001';
  state.specs['SPEC-001'] = { ...newSpecState(), baseSha: base, iterations: 2, tokens: 300, costUsd: 0.5, reopenFeedback: [] };
  await store.writeState(state);
  await store.writeActiveIteration({ spec: 'SPEC-001', iteration: 2, preIterHead: base, branch: 'main', inProgress: [], fingerprints: {}, stateCopy: null });
  const config = await loadConfig(p.dir);
  const spec = /** @type {import('../../../packages/core/src/types.mjs').IndexedSpec} */ ((await loadSpecIndex(p.dir, 'specs')).get('SPEC-001'));
  const close = () => closeSpec({ repo: p.dir, store, config, state, spec, iteration: 2, receipt: passingReceipt('2') });
  return { p, base, hand, store, state, config, spec, close };
}

test('squashes checkpoints into one commit with the closure message and status built', async () => {
  const c = await closable();
  try {
    const r = await c.close();
    assert.equal(r.outcome, 'built');
    const head = /** @type {string} */ (await headSha(c.p.dir));
    assert.equal(await c.p.git('rev-parse', 'HEAD~1'), c.base);
    assert.equal(await c.p.git('log', '-1', '--format=%s'), 'feat(core): demo feature');
    const trailers = await commitTrailers(c.p.dir, head);
    assert.deepEqual(trailers['Nyitl-Spec'], ['SPEC-001']);
    assert.deepEqual(trailers['Nyitl-Round'], ['1']);
    assert.deepEqual(trailers['Nyitl-Iterations'], ['2']);
    assert.deepEqual(trailers['Nyitl-Tokens'], ['300']);
    const specDiff = (await c.p.git('diff', '--unified=0', 'HEAD~1', 'HEAD', '--', 'specs/SPEC-001.md')).split('\n').filter((l) => /^[+-][^+-]/.test(l));
    assert.deepEqual(specDiff, ['-status: ready', '+status: built']);
    assert.deepEqual((await c.p.git('show', '--name-only', '--format=', 'HEAD')).split('\n').sort(), ['specs/SPEC-001.md', 'src/one.txt', 'src/two.txt']);
    assert.ok(await c.p.git('rev-parse', 'refs/nyitl/checkpoints/SPEC-001/iter-2'));
    assert.equal(await isClean(c.p.dir), true);
    const state = await c.store.readState();
    assert.equal(state?.specs['SPEC-001'].status, 'built');
    assert.equal(state?.specs['SPEC-001'].builtCommit, head);
    assert.equal(state?.closing, null);
    assert.equal(state?.currentSpec, null);
    assert.equal(r.receipt.checkpoint, head);
    assert.equal(JSON.parse(await readFile(join(c.store.paths.receipts('SPEC-001'), '0002.json'), 'utf8')).checkpoint, head);
    assert.equal(await c.store.readActiveIteration(), null);
  } finally {
    await c.p.cleanup();
  }
});

test('commits made by hand are never rewritten', async () => {
  const c = await closable({ handCommit: true });
  try {
    assert.equal(await squashBase(c.p.dir, c.base), c.hand);
    const r = await c.close();
    assert.equal(r.outcome, 'built');
    assert.equal(await c.p.git('rev-parse', 'HEAD~1'), c.hand);
    assert.equal(await c.p.git('log', '-1', '--format=%s', 'HEAD~1'), 'fix: a human fix during pause');
  } finally {
    await c.p.cleanup();
  }
});

test('pre-close checkpoint carries the checkpoint trailers and closing is persisted before the reset', async () => {
  const c = await closable();
  try {
    const probe = join(c.p.dir, '.nyitl', 'tmp', 'probe');
    await mkdir(join(c.p.dir, '.nyitl', 'tmp'), { recursive: true });
    await hook(c.p, 'pre-commit', `cp .nyitl/state.json "${probe}.state"; cp .nyitl/receipts/SPEC-001/0002.json "${probe}.receipt"; test -e .nyitl/active-iteration.json && touch "${probe}.ai"; exit 0`);
    const r = await c.close();
    assert.equal(r.outcome, 'built');
    const seen = JSON.parse(await readFile(`${probe}.state`, 'utf8'));
    const preClose = await c.p.git('rev-parse', 'refs/nyitl/checkpoints/SPEC-001/iter-2');
    assert.deepEqual(seen.closing, { spec: 'SPEC-001', preCloseHead: preClose, iteration: 2 });
    // The passing receipt is written before the commit, so a crash after it still finds it.
    const early = JSON.parse(await readFile(`${probe}.receipt`, 'utf8'));
    assert.deepEqual([early.verdict, early.checkpoint], ['pass', preClose]);
    assert.equal(await c.p.git('log', '-1', '--format=%s', preClose), 'chore(nyitl): checkpoint SPEC-001 iter 2 pre-close');
    assert.deepEqual(await commitTrailers(c.p.dir, preClose), { 'Nyitl-Spec': ['SPEC-001'], 'Nyitl-Iteration': ['2'], 'Nyitl-Checkpoint': ['agent'] });
    assert.equal(existsSync(`${probe}.ai`), false, 'active-iteration.json is gone once closing is persisted');
  } finally {
    await c.p.cleanup();
  }
});

test('pre-commit failure rolls back to preCloseHead with a clean tree and returns retry', async () => {
  const c = await closable();
  try {
    await hook(c.p, 'pre-commit', 'if git diff --cached --name-only | grep -q src/two.txt; then echo "lint: two.txt is ugly"; exit 1; fi');
    const r = await c.close();
    assert.equal(r.outcome, 'retry');
    assert.match(r.output, /two.txt is ugly/);
    const preClose = await c.p.git('rev-parse', 'refs/nyitl/checkpoints/SPEC-001/iter-2');
    assert.equal(await headSha(c.p.dir), preClose);
    assert.equal(await isClean(c.p.dir), true);
    assert.match(await c.p.read('specs/SPEC-001.md'), /^status: ready$/m);
    const state = await c.store.readState();
    assert.equal(state?.closing, null);
    assert.equal(state?.specs['SPEC-001'].status, 'ready');
  } finally {
    await c.p.cleanup();
  }
});

test('retry and fatal rewrite the passing receipt as fail [commit] with the hook output and a failure signature', async () => {
  const c = await closable();
  try {
    await hook(c.p, 'pre-commit', 'if git diff --cached --name-only | grep -q src/two.txt; then echo "lint: two.txt is ugly"; exit 1; fi');
    const r = await c.close();
    assert.equal(r.outcome, 'retry');
    const saved = JSON.parse(await readFile(join(c.store.paths.receipts('SPEC-001'), '0002.json'), 'utf8'));
    assert.equal(saved.verdict, 'fail');
    const commit = saved.gates.find((/** @type {any} */ g) => g.name === 'commit');
    assert.equal(commit.status, 'fail');
    assert.match(commit.outputTail, /two.txt is ugly/);
    assert.match(saved.failureSignature, /^[0-9a-f]{64}$/);
    assert.equal(saved.checkpoint, await c.p.git('rev-parse', 'refs/nyitl/checkpoints/SPEC-001/iter-2'));
    assert.deepEqual(r.receipt, saved);
    assert.equal(JSON.parse(await readFile(c.store.paths.lastReceipt, 'utf8')).verdict, 'fail');
  } finally {
    await c.p.cleanup();
  }
});

test('pre-commit failing on the spec alone is fatal', async () => {
  const c = await closable();
  try {
    await hook(c.p, 'pre-commit', 'if git diff --cached --name-only | grep -q specs/; then echo "specs are frozen"; exit 1; fi');
    const r = await c.close();
    assert.equal(r.outcome, 'fatal');
    assert.match(r.output, /specs are frozen/);
    assert.equal(await isClean(c.p.dir), true);
    const saved = JSON.parse(await readFile(join(c.store.paths.receipts('SPEC-001'), '0002.json'), 'utf8'));
    assert.equal(saved.verdict, 'fail');
    assert.match(saved.gates.at(-1).outputTail, /specs are frozen/);
    assert.match(saved.failureSignature, /^[0-9a-f]{64}$/);
    assert.equal(saved.checkpoint, await c.p.git('rev-parse', 'refs/nyitl/checkpoints/SPEC-001/iter-2'));
    assert.equal(JSON.parse(await readFile(c.store.paths.lastReceipt, 'utf8')).verdict, 'fail');
  } finally {
    await c.p.cleanup();
  }
});

test('the spec-only check keeps the spec fix the human made during a pause', async () => {
  const c = await closable({ specOptions: { extraBody: 'LINT-ERROR' } });
  try {
    // The human fixes the spec during a pause: a manual checkpoint above the squash base.
    await c.p.write('specs/SPEC-001.md', (await c.p.read('specs/SPEC-001.md')).replace('LINT-ERROR', 'Fixed.'));
    await c.p.git('add', 'specs/SPEC-001.md');
    await c.p.git('commit', '-q', '-m', 'chore(nyitl): manual changes during pause SPEC-001', '-m', 'Nyitl-Spec: SPEC-001\nNyitl-Checkpoint: manual');
    await hook(c.p, 'pre-commit', [
      'if git diff --cached --name-only | grep -q src/two.txt; then echo "lint: src/two.txt"; exit 1; fi',
      'if grep -q LINT-ERROR specs/SPEC-001.md; then echo "lint: the spec"; exit 1; fi',
    ].join('\n'));
    const r = await c.close();
    assert.equal(r.outcome, 'retry', r.output);
    assert.match(r.output, /lint: src\/two\.txt/);
  } finally {
    await c.p.cleanup();
  }
});

test('a spec the human broke during a pause is fatal, since the agent cannot fix it', async () => {
  const c = await closable();
  try {
    await c.p.write('specs/SPEC-001.md', `${await c.p.read('specs/SPEC-001.md')}\nLINT-ERROR\n`);
    await c.p.git('add', 'specs/SPEC-001.md');
    await c.p.git('commit', '-q', '-m', 'chore(nyitl): manual changes during pause SPEC-001', '-m', 'Nyitl-Spec: SPEC-001\nNyitl-Checkpoint: manual');
    await hook(c.p, 'pre-commit', 'if grep -q LINT-ERROR specs/SPEC-001.md; then echo "lint: the spec"; exit 1; fi');
    const r = await c.close();
    assert.equal(r.outcome, 'fatal', r.output);
    assert.match(r.output, /lint: the spec/);
  } finally {
    await c.p.cleanup();
  }
});

test('a whole-tree pre-commit hook failing on the agent code is a retry, not fatal', async () => {
  const c = await closable();
  try {
    await hook(c.p, 'pre-commit', 'if [ -f src/two.txt ] && grep -q "iteration 2" src/two.txt; then echo "lint: src/two.txt"; exit 1; fi');
    const r = await c.close();
    assert.equal(r.outcome, 'retry');
  } finally {
    await c.p.cleanup();
  }
});

test('a hook that rewrites the spec or always leaves files behind is fatal', async () => {
  for (const body of ['echo "# formatted" >> specs/SPEC-001.md; git add specs/SPEC-001.md', 'touch always-generated.txt']) {
    const c = await closable();
    try {
      await hook(c.p, 'pre-commit', `${body}; exit 0`);
      const r = await c.close();
      assert.equal(r.outcome, 'fatal', body);
      assert.equal(await isClean(c.p.dir), true, body);
    } finally {
      await c.p.cleanup();
    }
  }
});

test('a hook that rewrites files or leaves untracked files is a pre-commit failure', async () => {
  const staged = 'git diff --cached --name-only | grep -q src/two.txt';
  for (const body of [`if ${staged}; then echo "formatted" >> src/two.txt; fi`, `if ${staged}; then touch src/generated.txt; fi`, `if ${staged}; then echo "fixed" >> src/two.txt; git add src/two.txt; fi`]) {
    const c = await closable();
    try {
      await hook(c.p, 'pre-commit', `${body}; exit 0`);
      const r = await c.close();
      assert.equal(r.outcome, 'retry', body);
      assert.equal(await isClean(c.p.dir), true, body);
    } finally {
      await c.p.cleanup();
    }
  }
});

test('commit-msg failure is fatal at preflight and at closure', async () => {
  const c = await closable();
  try {
    await hook(c.p, 'commit-msg', 'grep -q "^Changelog-IT:" "$1" || { echo "missing Changelog-IT"; exit 1; }');
    const pre = await preflightCommitMsg({ repo: c.p.dir, message: 'feat(core): x\n\nNyitl-Spec: SPEC-001\n' });
    assert.equal(pre.ok, false);
    assert.match(pre.output, /missing Changelog-IT/);
    assert.equal((await preflightCommitMsg({ repo: c.p.dir, message: 'feat: x\n\nChangelog-IT: entry\n' })).ok, true);
    const r = await c.close();
    assert.equal(r.outcome, 'fatal');
    assert.match(r.output, /missing Changelog-IT/);
    assert.equal(await headSha(c.p.dir), await c.p.git('rev-parse', 'refs/nyitl/checkpoints/SPEC-001/iter-2'));
  } finally {
    await c.p.cleanup();
  }
});

test('failing post-commit is only a warning', async () => {
  const c = await closable();
  try {
    await hook(c.p, 'post-commit', 'echo run >> .nyitl/post-commit-runs; echo "notify failed"; exit 3');
    await hook(c.p, 'prepare-commit-msg', 'echo "Injected: yes" >> "$1"');
    const r = await c.close();
    assert.equal(r.outcome, 'built');
    assert.ok(r.receipt.warnings.some((w) => /post-commit/.test(w) && /notify failed/.test(w)));
    assert.equal(await c.p.read('.nyitl/post-commit-runs'), 'run\n', 'post-commit runs exactly once');
    assert.doesNotMatch(await c.p.git('log', '-1', '--format=%B'), /Injected/, 'prepare-commit-msg never edits the closure message');
  } finally {
    await c.p.cleanup();
  }
});

test('step 7 clears reopenFeedback and currentSpec and calls onSpecBuilt; hook exceptions land in the receipt', async () => {
  const c = await closable();
  try {
    c.state.specs['SPEC-001'].reopenFeedback = [{ spec: 'SPEC-001', round: 1, note: 'broken' }];
    /** @type {any[]} */
    const calls = [];
    c.config.hooks.onSpecBuilt = (/** @type {any} */ ctx, /** @type {any} */ receipt) => {
      calls.push({ ctx, receipt });
      throw new Error('notifier down');
    };
    const r = await c.close();
    assert.equal(r.outcome, 'built');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].receipt.checkpoint, await headSha(c.p.dir));
    const state = await c.store.readState();
    assert.deepEqual(state?.specs['SPEC-001'].reopenFeedback, []);
    assert.equal(state?.currentSpec, null);
    assert.ok(r.receipt.warnings.some((w) => /onSpecBuilt/.test(w) && /notifier down/.test(w)));
    assert.ok(JSON.parse(await readFile(join(c.store.paths.receipts('SPEC-001'), '0002.json'), 'utf8')).warnings.some((/** @type {string} */ w) => /notifier down/.test(w)));
  } finally {
    await c.p.cleanup();
  }
});

test('reconcileClosing finishes after a crash past git commit and rolls back before it', async () => {
  const c = await closable();
  try {
    assert.equal(await reconcileClosing({ repo: c.p.dir, store: c.store, config: c.config, state: c.state }), 'none');
    // Steps 1-4 by hand, then a "crash" right after git commit.
    const preCloseHead = /** @type {string} */ (await checkpointCommit(c.p.dir, { message: 'chore(nyitl): checkpoint SPEC-001 iter 2 pre-close', trailers: { 'Nyitl-Spec': 'SPEC-001', 'Nyitl-Iteration': '2', 'Nyitl-Checkpoint': 'agent' } }));
    c.state.closing = { spec: 'SPEC-001', preCloseHead, iteration: 2 };
    c.state.specs['SPEC-001'].reopenFeedback = [{ spec: 'SPEC-001', round: 1, note: 'broken' }];
    await c.store.writeState(c.state);
    await c.store.writeReceipt({ ...passingReceipt('2'), checkpoint: preCloseHead });
    /** @type {string[]} */
    const built = [];
    c.config.hooks.onSpecBuilt = (/** @type {any} */ ctx) => {
      built.push(ctx.spec);
    };
    await c.p.git('reset', '-q', '--soft', c.base);
    await c.p.write('specs/SPEC-001.md', (await c.p.read('specs/SPEC-001.md')).replace('status: ready', 'status: built'));
    await c.p.git('add', '-A');
    await c.p.git('commit', '-qm', 'feat(core): demo feature\n\nNyitl-Spec: SPEC-001\nNyitl-Round: 1\nNyitl-Iterations: 2');
    const final = /** @type {string} */ (await headSha(c.p.dir));
    const state = /** @type {any} */ (await c.store.readState());
    assert.equal(await reconcileClosing({ repo: c.p.dir, store: c.store, config: c.config, state }), 'finished');
    const after = await c.store.readState();
    assert.equal(after?.closing, null);
    assert.equal(after?.currentSpec, null);
    assert.equal(after?.specs['SPEC-001'].status, 'built');
    assert.equal(after?.specs['SPEC-001'].builtCommit, final);
    assert.deepEqual(after?.specs['SPEC-001'].reopenFeedback, []);
    assert.deepEqual(built, ['SPEC-001'], 'onSpecBuilt runs on the finished closure');
    assert.equal(JSON.parse(await readFile(join(c.store.paths.receipts('SPEC-001'), '0002.json'), 'utf8')).checkpoint, final);
    assert.equal(JSON.parse(await readFile(c.store.paths.lastReceipt, 'utf8')).checkpoint, final);
  } finally {
    await c.p.cleanup();
  }
  const d = await closable();
  try {
    const preCloseHead = /** @type {string} */ (await checkpointCommit(d.p.dir, { message: 'chore(nyitl): checkpoint SPEC-001 iter 2 pre-close', trailers: { 'Nyitl-Spec': 'SPEC-001', 'Nyitl-Iteration': '2', 'Nyitl-Checkpoint': 'agent' } }));
    d.state.closing = { spec: 'SPEC-001', preCloseHead, iteration: 2 };
    await d.store.writeState(d.state);
    await d.store.writeReceipt({ ...passingReceipt('2'), checkpoint: preCloseHead });
    await d.p.git('reset', '-q', '--soft', d.base);
    await d.p.write('specs/SPEC-001.md', (await d.p.read('specs/SPEC-001.md')).replace('status: ready', 'status: built'));
    await d.p.write('src/leftover.txt', 'half-done\n');
    const state = /** @type {any} */ (await d.store.readState());
    assert.equal(await reconcileClosing({ repo: d.p.dir, store: d.store, config: d.config, state }), 'rolledBack');
    assert.equal(await headSha(d.p.dir), preCloseHead);
    assert.equal(await isClean(d.p.dir), true);
    assert.match(await d.p.read('specs/SPEC-001.md'), /^status: ready$/m);
    assert.equal((await d.store.readState())?.closing, null);
    assert.equal((await d.store.readState())?.specs['SPEC-001'].status, 'ready');
    assert.equal(await d.store.readActiveIteration(), null);
    // The iteration did pass; only its closure was cut short, and the same spec goes on.
    const kept = JSON.parse(await readFile(join(d.store.paths.receipts('SPEC-001'), '0002.json'), 'utf8'));
    assert.deepEqual([kept.verdict, kept.checkpoint], ['pass', preCloseHead]);
  } finally {
    await d.p.cleanup();
  }
});

test('a clean tree closes without a pre-close checkpoint', async () => {
  const c = await closable();
  try {
    const agent = /** @type {string} */ (await checkpointCommit(c.p.dir, { message: 'chore(nyitl): checkpoint SPEC-001 iter 2 pass', trailers: { 'Nyitl-Spec': 'SPEC-001', 'Nyitl-Iteration': '2', 'Nyitl-Checkpoint': 'agent' } }));
    assert.equal(await isClean(c.p.dir), true);
    const r = await c.close();
    assert.equal(r.outcome, 'built');
    assert.equal(await c.p.git('rev-parse', 'refs/nyitl/checkpoints/SPEC-001/iter-2'), agent, 'the ref points at the existing checkpoint');
    assert.equal(r.receipt.checkpoint, await headSha(c.p.dir));
    assert.equal(await c.p.git('rev-parse', 'HEAD~1'), c.base, 'one squashed commit on the base');
    assert.doesNotMatch(await c.p.git('log', '--all', '--format=%s'), /pre-close/, 'no empty pre-close commit');
    assert.deepEqual((await c.p.git('show', '--name-only', '--format=', 'HEAD')).split('\n').sort(), ['specs/SPEC-001.md', 'src/one.txt', 'src/two.txt']);
    assert.equal((await c.store.readState())?.specs['SPEC-001'].status, 'built');
  } finally {
    await c.p.cleanup();
  }
});

test('signArgs places valid commit flags', async () => {
  assert.deepEqual(signArgs(/** @type {any} */ ({ commit: { sign: 'auto' } })), []);
  assert.deepEqual(signArgs(/** @type {any} */ ({ commit: { sign: true } })), ['-S']);
  assert.deepEqual(signArgs(/** @type {any} */ ({ commit: { sign: false } })), ['--no-gpg-sign']);
  const unsigned = await closable({ configSource: { commit: { sign: false } } });
  try {
    await unsigned.p.git('config', 'commit.gpgsign', 'true');
    await unsigned.p.git('config', 'gpg.program', '/bin/false');
    const r = await unsigned.close();
    assert.equal(r.outcome, 'built');
    assert.equal(await unsigned.p.git('log', '-1', '--format=%G?'), 'N');
  } finally {
    await unsigned.p.cleanup();
  }
  const auto = await closable();
  try {
    await auto.p.git('config', 'commit.gpgsign', 'true');
    await auto.p.git('config', 'gpg.program', '/bin/false');
    const r = await auto.close();
    assert.equal(r.outcome, 'fatal', 'auto follows the user setting, which fails here');
    assert.equal(await isClean(auto.p.dir), true);
  } finally {
    await auto.p.cleanup();
  }
});

test('reconcileClosing never mistakes an earlier closure for the current one', async () => {
  const c = await closable();
  try {
    await c.p.git('commit', '--allow-empty', '-qm', 'feat(core): demo feature\n\nNyitl-Spec: SPEC-001\nNyitl-Round: 1\nNyitl-Iterations: 3');
    const oldClosure = /** @type {string} */ (await headSha(c.p.dir));
    await c.p.write('src/three.txt', 'round 2\n');
    const preCloseHead = /** @type {string} */ (await checkpointCommit(c.p.dir, { message: 'chore(nyitl): checkpoint SPEC-001 iter 4 pre-close', trailers: { 'Nyitl-Spec': 'SPEC-001', 'Nyitl-Iteration': '4', 'Nyitl-Checkpoint': 'agent' } }));
    c.state.specs['SPEC-001'].round = 2;
    c.state.closing = { spec: 'SPEC-001', preCloseHead, iteration: 4 };
    await c.store.writeState(c.state);
    await c.p.git('reset', '-q', '--soft', oldClosure);
    const state = /** @type {any} */ (await c.store.readState());
    assert.equal(await reconcileClosing({ repo: c.p.dir, store: c.store, config: c.config, state }), 'rolledBack');
    assert.equal(await headSha(c.p.dir), preCloseHead);
  } finally {
    await c.p.cleanup();
  }
});

test('a reopened spec closes with the current round only', async () => {
  const c = await closable();
  try {
    c.state.specs['SPEC-001'] = { ...c.state.specs['SPEC-001'], round: 2, roundStart: { iterations: 5, tokens: 1000, costUsd: 1.25 }, iterations: 8, tokens: 1600, costUsd: 2, roundNullUsage: { tokens: 1, costUsd: 3 } };
    const r = await c.close();
    assert.equal(r.outcome, 'built');
    const trailers = await commitTrailers(c.p.dir, /** @type {string} */ (await headSha(c.p.dir)));
    assert.deepEqual(trailers['Nyitl-Round'], ['2']);
    assert.deepEqual(trailers['Nyitl-Iterations'], ['3']);
    assert.deepEqual(trailers['Nyitl-Tokens'], ['600 (partial)']);
    assert.deepEqual(trailers['Nyitl-Cost-USD'], ['unknown']);
  } finally {
    await c.p.cleanup();
  }
});

test('preflight never creates .nyitl, and squashBase takes the newest hand commit', async () => {
  const p = await makeProject({ specs: [specText()], scenario: { iterations: [[]] } });
  try {
    assert.equal((await preflightCommitMsg({ repo: p.dir, message: 'feat: x\n' })).ok, true);
    assert.equal(existsSync(join(p.dir, '.nyitl')), false);
    const base = /** @type {string} */ (await headSha(p.dir));
    const step = async (/** @type {string} */ name, /** @type {boolean} */ agent) => {
      await p.write(`src/${name}.txt`, name);
      if (agent) await checkpointCommit(p.dir, { message: `chore(nyitl): checkpoint ${name}`, trailers: { 'Nyitl-Checkpoint': 'agent' } });
      else {
        await p.git('add', '-A');
        await p.git('commit', '-qm', `fix: ${name}`);
      }
      return headSha(p.dir);
    };
    await step('hand1', false);
    await step('cp1', true);
    const hand2 = await step('hand2', false);
    await step('cp2', true);
    assert.equal(await squashBase(p.dir, base), hand2);
  } finally {
    await p.cleanup();
  }
});

test('an unexpected error before the closure commit rolls back to the pre-close checkpoint', async () => {
  const c = await closable();
  try {
    const broken = { ...c.spec, path: 'specs/MISSING.md' };
    const err = await closeSpec({ repo: c.p.dir, store: c.store, config: c.config, state: c.state, spec: broken, iteration: 2, receipt: passingReceipt('2') }).catch((e) => e);
    assert.ok(err instanceof Error, 'the error still surfaces');
    const checkpoint = await c.p.git('rev-parse', 'refs/nyitl/checkpoints/SPEC-001/iter-2');
    assert.equal(await headSha(c.p.dir), checkpoint, 'HEAD is back at the pre-close checkpoint');
    assert.equal(await isClean(c.p.dir), true);
    assert.equal(existsSync(join(c.p.dir, 'src/two.txt')), true, 'the work is kept');
    assert.equal(c.state.closing, null);
    assert.equal((await c.store.readState())?.closing, null);
  } finally {
    await c.p.cleanup();
  }
});
