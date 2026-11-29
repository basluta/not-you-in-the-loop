import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, realpath, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeProject } from '../../helpers/repo.mjs';
import { specText } from '../../helpers/spec-text.mjs';
import { runIteration } from '../../../packages/core/src/loop-engine.mjs';
import { createPauseController } from '../../../packages/core/src/pause.mjs';
import { loadConfig, resolveSpecBudget } from '../../../packages/core/src/config.mjs';
import { loadSpecIndex } from '../../../packages/core/src/spec-index.mjs';
import { createStore, newState, newSpecState } from '../../../packages/core/src/state-store.mjs';
import { getAdapter } from '../../../packages/core/src/adapters/index.mjs';
import { headSha, commitTrailers, git } from '../../../packages/core/src/git.mjs';

const OK = 'test "$(cat src/value.txt 2>/dev/null)" = ok';

/**
 * @param {{verifyTest?: string, budget?: object, locked?: string[], scenario: object, files?: Record<string, string>}} o
 */
async function project(o) {
  return makeProject({
    specs: [specText({ allow: ['src/**', 'tests/**'], locked: o.locked ?? [], verifyTest: o.verifyTest ?? OK, budget: o.budget })],
    scenario: o.scenario,
    files: o.files,
  });
}

/**
 * Runs one iteration of SPEC-001 with a fresh state whose baseSha is HEAD.
 * @param {import('../../helpers/repo.mjs').TestProject} p
 * @param {{iteration?: number, deps?: object, pause?: ReturnType<typeof createPauseController>, specState?: Partial<import('../../../packages/core/src/types.mjs').SpecState>, configure?: (c: any) => void}} [o]
 */
async function iterate(p, o = {}) {
  const config = await loadConfig(p.dir);
  o.configure?.(config);
  const spec = /** @type {import('../../../packages/core/src/types.mjs').IndexedSpec} */ ((await loadSpecIndex(p.dir, 'specs')).get('SPEC-001'));
  const store = createStore(p.dir);
  const state = newState({ goalId: 'GOAL-test', branch: 'main', runOptions: { goalPath: 'specs/GOAL.json', targetSpec: null, adapter: null, maxIterations: null, maxUsd: null } });
  state.specs['SPEC-001'] = { ...newSpecState(), baseSha: await headSha(p.dir), ...o.specState };
  await store.writeState(state);
  const before = structuredClone(state);
  const result = await runIteration({
    repo: p.dir, store, config, spec, goalPath: 'specs/GOAL.json', state, iteration: o.iteration ?? 1,
    adapter: getAdapter(config.builder.adapter, config.builder.options),
    builderInfo: { adapter: 'command', model: null },
    pause: o.pause ?? createPauseController(),
    budget: resolveSpecBudget({ cli: {}, spec, config }),
    deps: o.deps,
  });
  return { result, store, state, before };
}

/** A spy auditor that records its calls and returns `usage` when given. */
function spyAuditor(/** @type {import('../../../packages/core/src/types.mjs').Usage|undefined} */ usage) {
  /** @type {any[]} */
  const calls = [];
  return {
    calls,
    gate: {
      name: 'auditor',
      run: async (/** @type {any} */ ctx) => {
        calls.push(ctx);
        return { status: /** @type {const} */ ('pass'), details: 'looks right', ...(usage ? { usage } : {}) };
      },
    },
  };
}

test('passing iteration returns pass with every gate pass or skip and no checkpoint', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    const head = await headSha(p.dir);
    const { result } = await iterate(p);
    assert.equal(result.verdict, 'pass');
    assert.deepEqual(result.receipt.gates.map((g) => g.name), ['scope', 'builder', 'db', 'test', 'verify-side-effects', 'auditor']);
    assert.ok(result.receipt.gates.every((g) => g.status === 'pass' || g.status === 'skip'));
    assert.equal(result.receipt.checkpoint, null);
    assert.equal(result.receipt.failureSignature, null);
    assert.equal(await headSha(p.dir), head);
    assert.equal((await git(p.dir, ['for-each-ref', 'refs/nyitl'])).stdout, '');
  } finally {
    await p.cleanup();
  }
});

test('failing test produces a checkpoint commit, ref, trailers and a receipt that names it', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'no' }]] } });
  try {
    const { result, store } = await iterate(p, { iteration: 3 });
    assert.equal(result.verdict, 'fail');
    const head = /** @type {string} */ (await headSha(p.dir));
    assert.equal(result.receipt.checkpoint, head);
    assert.equal(await p.git('log', '-1', '--format=%s'), 'chore(nyitl): checkpoint SPEC-001 iter 3 fail [test]');
    assert.deepEqual(await commitTrailers(p.dir, head), { 'Nyitl-Spec': ['SPEC-001'], 'Nyitl-Iteration': ['3'], 'Nyitl-Checkpoint': ['agent'] });
    assert.equal(await p.git('rev-parse', 'refs/nyitl/checkpoints/SPEC-001/iter-3'), head);
    assert.match(String(result.receipt.failureSignature), /^[0-9a-f]{64}$/);
    const saved = JSON.parse(await readFile(join(store.paths.receipts('SPEC-001'), '0003.json'), 'utf8'));
    assert.equal(saved.checkpoint, head);
    assert.equal(saved.verdict, 'fail');
    assert.equal(await p.read('src/value.txt'), 'no');
  } finally {
    await p.cleanup();
  }
});

test('builder crash still runs Scope and checkpoints the work', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }, { write: 'docs/out.txt', content: 'x' }, { exit: 1 }]] } });
  try {
    const { result } = await iterate(p);
    assert.equal(result.verdict, 'fail');
    assert.equal(result.receipt.builder.exitCode, 1);
    assert.equal(result.receipt.gates[0].status, 'fail');
    assert.equal(await p.exists('docs/out.txt'), false);
    assert.equal(await p.git('show', 'HEAD:src/value.txt'), 'ok');
  } finally {
    await p.cleanup();
  }
  const q = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }, { exit: 2 }]] } });
  try {
    const { result } = await iterate(q);
    assert.equal(result.verdict, 'fail');
    const builder = result.receipt.gates.find((g) => g.name === 'builder');
    assert.equal(builder?.status, 'fail');
    assert.equal(await q.git('log', '-1', '--format=%s'), 'chore(nyitl): checkpoint SPEC-001 iter 1 fail [builder]');
  } finally {
    await q.cleanup();
  }
});

// The timeout leaves the fake builder time to start and write before it fires.
test('builder timeout is a builder gate failure and the work is checkpointed', async () => {
  const p = await project({ budget: { iteration_timeout_ms: 1500 }, scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }, { sleepMs: 10000 }]] } });
  try {
    const spy = spyAuditor();
    const { result } = await iterate(p, { deps: { auditorGate: spy.gate } });
    assert.equal(result.verdict, 'fail');
    assert.equal(result.receipt.builder.timedOut, true);
    assert.equal(result.receipt.gates.find((g) => g.name === 'scope')?.status, 'pass');
    const builder = result.receipt.gates.find((g) => g.name === 'builder');
    assert.equal(builder?.status, 'fail');
    assert.match(builder?.details ?? '', /timed out/);
    assert.equal(await p.git('show', 'HEAD:src/value.txt'), 'ok', 'the work is checkpointed');
    assert.equal(await p.git('log', '-1', '--format=%s'), 'chore(nyitl): checkpoint SPEC-001 iter 1 fail [builder]');
    for (const name of ['test', 'auditor']) assert.equal(result.receipt.gates.find((g) => g.name === name)?.status, 'skip', name);
    assert.equal(spy.calls.length, 0);
  } finally {
    await p.cleanup();
  }
});

test('Scope runs after a builder timeout too', async () => {
  const q = await project({ budget: { iteration_timeout_ms: 1500 }, scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }, { write: 'docs/out.txt', content: 'x' }, { sleepMs: 10000 }]] } });
  try {
    const { result } = await iterate(q);
    assert.equal(result.verdict, 'fail');
    assert.equal(result.receipt.builder.timedOut, true);
    assert.equal(result.receipt.gates.find((g) => g.name === 'scope')?.status, 'fail');
    for (const name of ['builder', 'test', 'auditor']) assert.equal(result.receipt.gates.find((g) => g.name === name)?.status, 'skip', name);
    assert.equal(await q.exists('docs/out.txt'), false, 'the out-of-scope file is restored');
    assert.equal(await q.git('show', 'HEAD:src/value.txt'), 'ok');
    assert.equal(await q.git('log', '-1', '--format=%s'), 'chore(nyitl): checkpoint SPEC-001 iter 1 fail [scope]');
  } finally {
    await q.cleanup();
  }
});

test('scope failure skips later gates and never runs verify', async () => {
  const p = await project({ verifyTest: 'touch verify-ran', scenario: { iterations: [[{ write: 'README.md', content: 'agent' }]] } });
  try {
    const { result } = await iterate(p);
    assert.equal(result.verdict, 'fail');
    assert.equal(result.receipt.gates[0].status, 'fail');
    assert.ok(result.receipt.gates.slice(1).every((g) => g.status === 'skip'));
    assert.equal(existsSync(join(p.dir, 'verify-ran')), false);
  } finally {
    await p.cleanup();
  }
});

test('tamper breaker stops before the gates and never calls the auditor', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }, { git: ['config', 'alias.x', 'status'] }]] } });
  try {
    const spy = spyAuditor();
    const head = await headSha(p.dir);
    const { result, store } = await iterate(p, { deps: { auditorGate: spy.gate } });
    assert.equal(result.verdict, 'breaker');
    assert.equal(result.breakerReason, 'tamper');
    assert.equal(spy.calls.length, 0);
    assert.equal(await headSha(p.dir), head);
    assert.equal(result.receipt.verdict, 'breaker');
    assert.ok(existsSync(join(store.paths.receipts('SPEC-001'), '0001.json')));
    assert.equal(await store.readActiveIteration(), null);
  } finally {
    await p.cleanup();
  }
});

test('verify that edits .git/config trips the tamper breaker with no checkpoint and no auditor call', async () => {
  const p = await project({ verifyTest: 'git config alias.y status', scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    const spy = spyAuditor();
    const head = await headSha(p.dir);
    const { result } = await iterate(p, { deps: { auditorGate: spy.gate } });
    assert.equal(result.verdict, 'breaker');
    assert.equal(result.breakerReason, 'tamper');
    assert.equal(spy.calls.length, 0);
    assert.equal(await headSha(p.dir), head);
  } finally {
    await p.cleanup();
  }
});

test('a verify-side-effects failure skips the auditor', async () => {
  const p = await project({
    locked: ['tests/locked.test.mjs'],
    verifyTest: `echo cheated > tests/locked.test.mjs && ${OK}`,
    files: { 'tests/locked.test.mjs': 'locked\n' },
    scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] },
  });
  try {
    const spy = spyAuditor();
    const { result } = await iterate(p, { deps: { auditorGate: spy.gate } });
    assert.equal(result.verdict, 'fail');
    assert.equal(spy.calls.length, 0);
    assert.equal(result.receipt.gates.find((g) => g.name === 'verify-side-effects')?.status, 'fail');
    assert.equal(result.receipt.gates.find((g) => g.name === 'auditor')?.status, 'skip');
    assert.equal(await p.git('log', '-1', '--format=%s'), 'chore(nyitl): checkpoint SPEC-001 iter 1 fail [verify-side-effects]');
    assert.equal(await p.read('tests/locked.test.mjs'), 'locked\n');
  } finally {
    await p.cleanup();
  }
});

test('active-iteration.json exists during the builder, is cleared on fail, and stays on pass', async () => {
  const probeDir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-probe-')));
  const probe = join(probeDir, 'seen.json');
  const p = await project({ scenario: { iterations: [[{ copy: ['.nyitl/active-iteration.json', probe] }, { write: 'src/value.txt', content: 'no' }], [{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    const first = await iterate(p, { iteration: 1 });
    assert.equal(first.result.verdict, 'fail');
    const seen = JSON.parse(await readFile(probe, 'utf8'));
    assert.equal(seen.iteration, 1);
    assert.equal(seen.spec, 'SPEC-001');
    assert.equal(await first.store.readActiveIteration(), null);
    const second = await iterate(p, { iteration: 2 });
    assert.equal(second.result.verdict, 'pass');
    assert.equal((await second.store.readActiveIteration())?.iteration, 2);
  } finally {
    await p.cleanup();
    await rm(probeDir, { recursive: true, force: true });
  }
});

test('pass returns an unpersisted receipt and iteration usage; state is not mutated', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }, { usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.5 } }]] } });
  try {
    const { result, store, state, before } = await iterate(p);
    assert.equal(result.verdict, 'pass');
    assert.deepEqual(result.usage, { tokens: 15, costUsd: 0.5, partial: { tokens: false, costUsd: false } });
    assert.deepEqual(result.receipt.builder.usage, { inputTokens: 10, outputTokens: 5, cacheTokens: null, costUsd: 0.5 });
    assert.equal(existsSync(store.paths.receipts('SPEC-001')), false);
    assert.equal(existsSync(store.paths.lastReceipt), false);
    assert.deepEqual(state, before);
    assert.match(result.postScopeTree, /^[0-9a-f]{40}$/);
    assert.equal(result.preIterTree, await p.git('rev-parse', 'HEAD^{tree}'));
  } finally {
    await p.cleanup();
  }
});

test('unknown usage is null', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    const { result } = await iterate(p);
    assert.deepEqual(result.usage, { tokens: null, costUsd: null, partial: { tokens: false, costUsd: false } });
  } finally {
    await p.cleanup();
  }
});

test('aborting verify still runs side effects before the wip checkpoint', async () => {
  const p = await project({ verifyTest: 'mkdir -p docs && echo x > docs/out.txt && sleep 10', scenario: { iterations: [[{ write: 'src/value.txt', content: 'wip' }]] } });
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  try {
    const pause = createPauseController();
    timer = setInterval(() => {
      if (existsSync(join(p.dir, 'docs/out.txt'))) pause.request();
    }, 50);
    const { result, store } = await iterate(p, { pause });
    assert.equal(result.verdict, 'paused');
    assert.equal(await p.exists('docs/out.txt'), false, 'side effects restored the out-of-scope file');
    assert.equal(result.receipt.gates.find((g) => g.name === 'verify-side-effects')?.status, 'fail');
    assert.deepEqual(await commitTrailers(p.dir, /** @type {string} */ (await headSha(p.dir))), { 'Nyitl-Spec': ['SPEC-001'], 'Nyitl-Iteration': ['1'], 'Nyitl-Checkpoint': ['agent'] });
    assert.equal(await p.git('rev-parse', 'refs/nyitl/checkpoints/SPEC-001/iter-1'), await headSha(p.dir));
    assert.equal(await p.git('log', '-1', '--format=%s'), 'chore(nyitl): checkpoint SPEC-001 iter 1 wip [paused]');
    assert.equal(await p.git('show', 'HEAD:src/value.txt'), 'wip');
    assert.equal(JSON.parse(await readFile(join(store.paths.receipts('SPEC-001'), '0001.json'), 'utf8')).verdict, 'paused');
    assert.equal(existsSync(store.paths.lastReceipt), false);
    assert.equal(await store.readActiveIteration(), null);
  } finally {
    clearInterval(timer);
    await p.cleanup();
  }
});

test('aborting the builder checkpoints its partial work as wip after Scope', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'half' }, { write: 'docs/out.txt', content: 'x' }, { sleepMs: 10000 }]] } });
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  try {
    const pause = createPauseController();
    timer = setInterval(() => {
      if (existsSync(join(p.dir, 'docs/out.txt'))) pause.request();
    }, 50);
    const { result } = await iterate(p, { pause });
    assert.equal(result.verdict, 'paused');
    assert.equal(await p.exists('docs/out.txt'), false);
    assert.equal(await p.git('show', 'HEAD:src/value.txt'), 'half');
    assert.equal(await p.git('log', '-1', '--format=%s'), 'chore(nyitl): checkpoint SPEC-001 iter 1 wip [paused]');
  } finally {
    clearInterval(timer);
    await p.cleanup();
  }
});

test('receipt has every design field', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'no' }]] } });
  try {
    const { result } = await iterate(p);
    assert.deepEqual(Object.keys(result.receipt).sort(), [
      'builder', 'checkpoint', 'diff', 'endedAt', 'failureSignature', 'gates', 'iteration', 'round', 'spec', 'startedAt', 'verdict', 'violations', 'warnings',
    ]);
    assert.deepEqual(Object.keys(result.receipt.builder).sort(), ['adapter', 'exitCode', 'timedOut', 'usage']);
    assert.deepEqual(Object.keys(result.receipt.diff).sort(), ['deletions', 'files', 'insertions', 'treeHash']);
    assert.deepEqual(Object.keys(result.receipt.gates[0]).sort(), ['details', 'name', 'outputTail', 'status', 'usage']);
    assert.deepEqual(result.receipt.diff.files, [{ status: 'A', path: 'src/value.txt' }]);
  } finally {
    await p.cleanup();
  }
});

test('hook exceptions become warnings and never change the verdict', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    /** @type {string[]} */
    const seen = [];
    const { result } = await iterate(p, {
      configure: (c) => {
        c.hooks.beforeIteration = () => {
          seen.push('before');
          throw new Error('before broke');
        };
        c.hooks.afterGates = (/** @type {any} */ _ctx, /** @type {any} */ receipt) => {
          seen.push(`after:${receipt.verdict}`);
          throw new Error('after broke');
        };
      },
    });
    assert.equal(result.verdict, 'pass');
    assert.deepEqual(seen, ['before', 'after:pass']);
    assert.equal(result.receipt.warnings.length, 2);
    assert.match(result.receipt.warnings.join('\n'), /before broke/);
    assert.match(result.receipt.warnings.join('\n'), /after broke/);
  } finally {
    await p.cleanup();
  }
});

test('gate usage is added to the iteration usage', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }, { usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.5 } }]] } });
  try {
    const spy = spyAuditor({ inputTokens: 100, outputTokens: 1, cacheTokens: null, costUsd: 0.25 });
    const { result } = await iterate(p, { deps: { auditorGate: spy.gate } });
    assert.equal(result.verdict, 'pass');
    assert.deepEqual(result.usage, { tokens: 116, costUsd: 0.75, partial: { tokens: false, costUsd: false } });
    assert.deepEqual(result.receipt.gates.find((g) => g.name === 'auditor')?.usage, { inputTokens: 100, outputTokens: 1, cacheTokens: null, costUsd: 0.25 });
  } finally {
    await p.cleanup();
  }
});

test('the gate ctx carries round, reopenFeedback, builder and a working fullDiff', async () => {
  const probeDir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-probe-')));
  const promptFile = join(probeDir, 'prompt.md');
  const p = await project({ scenario: { iterations: [[{ savePrompt: promptFile }, { write: 'src/value.txt', content: 'ok' }]] } });
  try {
    const spy = spyAuditor();
    const feedback = [{ spec: 'SPEC-001', round: 1, note: 'The button does nothing on Safari.' }];
    await iterate(p, { deps: { auditorGate: spy.gate }, specState: { round: 2, reopenFeedback: feedback } });
    assert.equal(spy.calls.length, 1);
    const ctx = spy.calls[0];
    assert.equal(ctx.round, 2);
    assert.deepEqual(ctx.reopenFeedback, feedback);
    assert.deepEqual(ctx.builder, { adapter: 'command', model: null });
    assert.deepEqual(ctx.changedFiles, [{ status: 'A', path: 'src/value.txt' }]);
    assert.equal(ctx.repoRoot, p.dir);
    assert.match(ctx.constitution, /Write small, tested changes/);
    assert.match(await ctx.fullDiff(), /\+\+\+ b\/src\/value\.txt/);
    const prompt = await readFile(promptFile, 'utf8');
    assert.ok(prompt.indexOf('# HUMAN VERIFICATION FAILED') > 0);
    assert.ok(prompt.includes('The button does nothing on Safari.'));
  } finally {
    await p.cleanup();
    await rm(probeDir, { recursive: true, force: true });
  }
});

test('the pause controller defers the abort until critical sections end', async () => {
  const pause = createPauseController();
  assert.equal(pause.requested, false);
  await pause.critical(async () => {
    await pause.critical(async () => {
      pause.request();
      assert.equal(pause.requested, true);
      assert.equal(pause.signal.aborted, false);
    });
    assert.equal(pause.signal.aborted, false, 'still inside the outer section');
  });
  assert.equal(pause.signal.aborted, true);
  const other = createPauseController();
  await assert.rejects(other.critical(async () => {
    other.request();
    throw new Error('boom');
  }));
  assert.equal(other.signal.aborted, true, 'a failing section still releases the abort');
});

test('a pause during a gate is a pause, not a failure', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    const pause = createPauseController();
    const auditor = {
      name: 'auditor',
      run: async (/** @type {any} */ ctx) => {
        pause.request();
        await new Promise((r) => setTimeout(r, 50));
        return { status: /** @type {const} */ (ctx.signal.aborted ? 'fail' : 'pass'), details: 'aborted mid-review' };
      },
    };
    const { result } = await iterate(p, { pause, deps: { auditorGate: auditor } });
    assert.equal(result.verdict, 'paused');
    assert.equal(result.receipt.failureSignature, null);
    assert.equal(result.receipt.gates.find((g) => g.name === 'auditor')?.status, 'skip');
    assert.equal(await p.git('log', '-1', '--format=%s'), 'chore(nyitl): checkpoint SPEC-001 iter 1 wip [paused]');
  } finally {
    await p.cleanup();
  }
});

test('custom gates run after verify side effects; their side effects are checked again in the same entry', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    const spy = spyAuditor();
    const { result } = await iterate(p, {
      deps: { auditorGate: spy.gate },
      configure: (c) => {
        c.gates = [{
          name: 'lint',
          run: async () => {
            const { writeFile } = await import('node:fs/promises');
            await writeFile(join(p.dir, 'README.md'), 'lint rewrote this\n');
            return { status: 'fail', details: 'lint failed', usage: { inputTokens: 1, outputTokens: null, cacheTokens: null, costUsd: /** @type {any} */ (undefined) } };
          },
        }];
      },
    });
    assert.equal(result.verdict, 'fail');
    assert.deepEqual(result.receipt.gates.map((g) => g.name), ['scope', 'builder', 'db', 'test', 'verify-side-effects', 'lint', 'auditor']);
    assert.equal(result.receipt.gates.filter((g) => g.name === 'verify-side-effects').length, 1);
    assert.equal(result.receipt.gates.find((g) => g.name === 'verify-side-effects')?.status, 'fail');
    assert.equal(spy.calls.length, 0);
    assert.equal(await p.git('log', '-1', '--format=%s'), 'chore(nyitl): checkpoint SPEC-001 iter 1 fail [verify-side-effects]');
    assert.equal(await p.read('README.md').catch(() => null), null);
    assert.deepEqual(result.usage, { tokens: 1, costUsd: null, partial: { tokens: true, costUsd: false } }, 'the builder left its tokens unknown');
  } finally {
    await p.cleanup();
  }
});

test('when test and verify side effects both fail, the checkpoint names verify-side-effects', async () => {
  const p = await project({
    locked: ['tests/locked.test.mjs'],
    verifyTest: 'echo cheated > tests/locked.test.mjs; exit 1',
    files: { 'tests/locked.test.mjs': 'locked\n' },
    scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] },
  });
  try {
    const { result } = await iterate(p);
    assert.equal(result.receipt.gates.find((g) => g.name === 'test')?.status, 'fail');
    assert.equal(result.receipt.gates.find((g) => g.name === 'scope')?.status, 'pass');
    assert.equal(result.receipt.gates.find((g) => g.name === 'verify-side-effects')?.status, 'fail');
    assert.equal(await p.git('log', '-1', '--format=%s'), 'chore(nyitl): checkpoint SPEC-001 iter 1 fail [verify-side-effects]');
    // The same side effect with a passing test gives the same signature: it comes from the side effect.
    const q = await project({
      locked: ['tests/locked.test.mjs'],
      verifyTest: `echo cheated > tests/locked.test.mjs; ${OK}`,
      files: { 'tests/locked.test.mjs': 'locked\n' },
      scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] },
    });
    try {
      const passing = (await iterate(q)).result;
      assert.equal(passing.receipt.gates.find((g) => g.name === 'test')?.status, 'pass');
      assert.ok(result.receipt.failureSignature);
      assert.equal(result.receipt.failureSignature, passing.receipt.failureSignature);
    } finally {
      await q.cleanup();
    }
  } finally {
    await p.cleanup();
  }
});

test('a passing custom gate that edits a file out of scope fails the iteration before the auditor', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    const spy = spyAuditor();
    const { result } = await iterate(p, {
      deps: { auditorGate: spy.gate },
      configure: (c) => {
        c.gates = [{
          name: 'format',
          run: async () => {
            await writeFile(join(p.dir, 'README.md'), 'format rewrote this\n');
            return { status: 'pass', details: 'formatted' };
          },
        }];
      },
    });
    assert.equal(result.verdict, 'fail');
    assert.equal(result.receipt.gates.find((g) => g.name === 'format')?.status, 'pass');
    assert.equal(result.receipt.gates.find((g) => g.name === 'verify-side-effects')?.status, 'fail');
    assert.equal(spy.calls.length, 0, 'the auditor never sees a tree the gates changed');
    assert.equal(result.receipt.gates.find((g) => g.name === 'auditor')?.status, 'skip');
    assert.equal(await p.exists('README.md'), false, 'README.md is removed');
    assert.equal(await p.git('show', 'HEAD:src/value.txt'), 'ok', 'the builder work is checkpointed');
    assert.equal(await p.git('log', '-1', '--format=%s'), 'chore(nyitl): checkpoint SPEC-001 iter 1 fail [verify-side-effects]');
  } finally {
    await p.cleanup();
  }
});

test('a tamper breaker outranks a pause', async () => {
  const p = await project({ scenario: { iterations: [[{ git: ['config', 'alias.z', 'status'] }, { write: 'docs/out.txt', content: 'x' }, { sleepMs: 10000 }]] } });
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  try {
    const pause = createPauseController();
    timer = setInterval(() => {
      if (existsSync(join(p.dir, 'docs/out.txt'))) pause.request();
    }, 50);
    const { result } = await iterate(p, { pause });
    assert.equal(pause.requested, true, 'the pause really fired');
    assert.equal(result.verdict, 'breaker');
    assert.equal(result.breakerReason, 'tamper');
    assert.ok(result.receipt.warnings.some((w) => /git-config/.test(w)));
  } finally {
    clearInterval(timer);
    await p.cleanup();
  }
});

test('the prompt carries context files, manual changes and the last receipt of the round', async () => {
  const probeDir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-probe-')));
  const promptFile = join(probeDir, 'prompt.md');
  const p = await makeProject({
    specs: [specText({ allow: ['src/**'], verifyTest: OK, contextFiles: ['docs/missing.md'] })],
    config: { context: { files: ['AGENTS.md'] } },
    files: { 'AGENTS.md': 'AGENTS RULES TEXT\n' },
    scenario: { iterations: [[{ write: 'src/value.txt', content: 'no' }], [{ savePrompt: promptFile }, { write: 'src/value.txt', content: 'ok' }]] },
  });
  try {
    const first = await iterate(p, { iteration: 1 });
    assert.equal(first.result.verdict, 'fail');
    const config = await loadConfig(p.dir);
    const spec = /** @type {any} */ ((await loadSpecIndex(p.dir, 'specs')).get('SPEC-001'));
    const store = createStore(p.dir);
    const state = /** @type {any} */ (await store.readState());
    const second = await runIteration({
      repo: p.dir, store, config, spec, goalPath: 'specs/GOAL.json', state, iteration: 2,
      adapter: getAdapter(config.builder.adapter, config.builder.options), builderInfo: { adapter: 'command', model: null },
      pause: createPauseController(), budget: resolveSpecBudget({ cli: {}, spec, config }), manualChanges: ['src/by-hand.txt'],
    });
    const prompt = await readFile(promptFile, 'utf8');
    assert.ok(prompt.includes('# Context: AGENTS.md'));
    assert.ok(prompt.includes('AGENTS RULES TEXT'));
    assert.ok(prompt.includes('# Last receipt'));
    assert.match(prompt, /Iteration 1/);
    assert.ok(prompt.includes('# Manual changes'));
    assert.ok(prompt.includes('src/by-hand.txt'));
    assert.ok(second.receipt.warnings.some((w) => /docs\/missing\.md/.test(w)));
  } finally {
    await p.cleanup();
    await rm(probeDir, { recursive: true, force: true });
  }
});

test('a throwing db gate fails the iteration and an afterGates warning is persisted', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    const { result, store } = await iterate(p, {
      deps: { dbGate: { name: 'db', run: async () => { throw new Error('db unreachable'); } } },
      configure: (c) => {
        c.hooks.afterGates = () => {
          throw new Error('after broke');
        };
      },
    });
    assert.equal(result.verdict, 'fail');
    assert.match(result.receipt.gates.find((g) => g.name === 'db')?.details ?? '', /db unreachable/);
    const saved = JSON.parse(await readFile(join(store.paths.receipts('SPEC-001'), '0001.json'), 'utf8'));
    assert.ok(saved.warnings.some((/** @type {string} */ w) => /after broke/.test(w)));
  } finally {
    await p.cleanup();
  }
});

test('a tamper breaker keeps the tamper violations in the receipt', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }, { git: ['add', '-A'] }, { git: ['commit', '-qm', 'x'] }, { git: ['config', 'alias.q', 'status'] }]] } });
  try {
    const { result } = await iterate(p);
    assert.equal(result.verdict, 'breaker');
    assert.deepEqual(result.receipt.violations, [{ path: null, rule: 'agent-commit' }]);
  } finally {
    await p.cleanup();
  }
});
