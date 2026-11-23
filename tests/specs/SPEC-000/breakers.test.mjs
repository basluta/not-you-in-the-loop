import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, chmod, readFile, mkdtemp, rm, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeProject } from '../../helpers/repo.mjs';
import { specText } from '../../helpers/spec-text.mjs';
import { runGoal, checkSpecBudget, checkGoalBudget, updateStall } from '../../../packages/core/src/goal-runner.mjs';
import { createStore, newSpecState, newState } from '../../../packages/core/src/state-store.mjs';

const OK = 'test "$(cat src/value.txt 2>/dev/null)" = ok';

/**
 * @param {{scenario: object, budget?: object, specs?: string[], goal?: any}} o
 */
async function project(o) {
  return makeProject({
    specs: o.specs ?? [specText({ allow: ['src/**'], verifyTest: OK, budget: o.budget })],
    scenario: o.scenario,
    goal: o.goal,
  });
}

/** @param {import('../../helpers/repo.mjs').TestProject} p @param {string[]} [lines] */
const run = (p, lines = []) => runGoal({ cwd: p.dir, log: (l) => lines.push(l) });

/** @param {import('../../helpers/repo.mjs').TestProject} p */
const state = async (p) => /** @type {import('../../../packages/core/src/types.mjs').State} */ (await createStore(p.dir).readState());

/**
 * Adds an onBreaker hook that writes the reason to `probe`, and commits it.
 * @param {import('../../helpers/repo.mjs').TestProject} p
 * @param {string} probe
 */
async function withBreakerProbe(p, probe) {
  const source = await p.read('nyitl.config.mjs');
  await p.write('nyitl.config.mjs', `import { writeFileSync } from 'node:fs';\n${source.replace('export default {', `export default {\n  hooks: { onBreaker: (ctx, reason) => { writeFileSync(${JSON.stringify(probe)}, String(reason)); throw new Error('notifier down'); } },`)}`);
  await p.git('commit', '-qam', 'chore: breaker probe');
}

const budget = { max_iterations: 8, max_tokens: 500000, max_usd: 10, stall_limit: 3, iteration_timeout_ms: 1200000 };

test('checkSpecBudget counts from roundStart; checkGoalBudget treats null as unlimited', () => {
  const s = { ...newSpecState(), round: 2, roundStart: { iterations: 5, tokens: 1000, costUsd: 4 }, iterations: 6, tokens: 1500, costUsd: 5 };
  assert.equal(checkSpecBudget(s, { ...budget, max_iterations: 2 }), null);
  assert.equal(checkSpecBudget({ ...s, iterations: 7 }, { ...budget, max_iterations: 2 }), 'max_iterations');
  assert.equal(checkSpecBudget(s, { ...budget, max_tokens: 500 }), 'max_tokens');
  assert.equal(checkSpecBudget(s, { ...budget, max_usd: 1 }), 'max_usd');
  assert.equal(checkSpecBudget(s, { ...budget, max_usd: 1.5 }), null);
  const g = newState({ goalId: 'G', branch: 'b', runOptions: /** @type {any} */ ({}) });
  g.totals = { iterations: 3, tokens: 9000, costUsd: 7 };
  assert.equal(checkGoalBudget(g, { max_tokens: null, max_usd: null }), null);
  assert.equal(checkGoalBudget(g, { max_tokens: 9000, max_usd: null }), 'max_tokens');
  assert.equal(checkGoalBudget(g, { max_tokens: null, max_usd: 7 }), 'max_usd');
  assert.equal(checkGoalBudget(g, { max_tokens: 10000, max_usd: 8 }), null);
});

test('stall: unchanged tree after restore counts; changed tree with new signature resets', () => {
  const s = newSpecState();
  updateStall(s, { postScopeTree: 'T1', preIterTree: 'T1', signature: 'a' });
  assert.equal(s.stallCount, 1);
  assert.equal(s.lastFailureSignature, 'a');
  updateStall(s, { postScopeTree: 'T2', preIterTree: 'T1', signature: 'a' });
  assert.equal(s.stallCount, 2, 'a repeated signature counts too');
  updateStall(s, { postScopeTree: 'T3', preIterTree: 'T2', signature: 'b' });
  assert.equal(s.stallCount, 0);
  assert.equal(s.lastFailureSignature, 'b');
});

test('max_iterations trips after the configured failures', async () => {
  const probeDir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-probe-')));
  const probe = join(probeDir, 'reason');
  const p = await project({ budget: { max_iterations: 2, stall_limit: 9 }, scenario: { iterations: [[{ write: 'src/value.txt', content: 'one' }], [{ write: 'src/value.txt', content: 'two' }], [{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    await withBreakerProbe(p, probe);
    const lines = /** @type {string[]} */ ([]);
    const r = await run(p, lines);
    assert.equal(r.exitCode, 2, r.message);
    assert.match(r.message, /max_iterations/);
    const s = await state(p);
    assert.equal(s.status, 'breaker');
    assert.equal(s.breakerReason, 'max_iterations');
    assert.equal(s.specs['SPEC-001'].iterations, 2);
    assert.equal(await readFile(probe, 'utf8'), 'max_iterations');
    assert.ok(lines.some((l) => /onBreaker/.test(l) && /notifier down/.test(l)));
    assert.equal(existsSync(join(p.dir, '.nyitl', 'run.lock')), false);
  } finally {
    await p.cleanup();
    await rm(probeDir, { recursive: true, force: true });
  }
});

test('per-spec max_usd trips; a passing iteration over budget still closes', async () => {
  const usage = { usage: { inputTokens: 1, outputTokens: 1, costUsd: 6 } };
  const p = await project({ budget: { max_usd: 10, stall_limit: 9 }, scenario: { iterations: [[{ write: 'src/value.txt', content: 'one' }, usage], [{ write: 'src/value.txt', content: 'two' }, usage]] } });
  try {
    const r = await run(p);
    assert.equal(r.exitCode, 2, r.message);
    assert.equal((await state(p)).breakerReason, 'max_usd');
  } finally {
    await p.cleanup();
  }
  const q = await project({ budget: { max_usd: 10 }, scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }, { usage: { costUsd: 25 } }]] } });
  try {
    const r = await run(q);
    assert.equal(r.exitCode, 4, r.message);
  } finally {
    await q.cleanup();
  }
});

test('goal max_usd is checked before starting the next spec, which becomes currentSpec', async () => {
  const p = await project({
    specs: [
      specText({ id: 'SPEC-001', allow: ['src/one/**'], verifyTest: 'test -f src/one/done' }),
      specText({ id: 'SPEC-002', allow: ['src/two/**'], verifyTest: 'test -f src/two/done', dependsOn: ['SPEC-001'] }),
    ],
    goal: { id: 'GOAL-test', budget: { max_usd: 5 }, specs: ['SPEC-001', 'SPEC-002'] },
    scenario: { iterations: [[{ write: 'src/one/done', content: '1' }, { usage: { costUsd: 6 } }], [{ write: 'src/two/done', content: '2' }]] },
  });
  try {
    const r = await run(p);
    assert.equal(r.exitCode, 2, r.message);
    const s = await state(p);
    assert.equal(s.breakerReason, 'max_usd');
    assert.equal(s.currentSpec, 'SPEC-002');
    assert.equal(s.specs['SPEC-002'].iterations, 0, 'the next spec never started');
    assert.match(await p.read('specs/SPEC-001.md'), /^status: built$/m);
  } finally {
    await p.cleanup();
  }
});

test('stall: repeated signature trips at stall_limit 3', async () => {
  const p = await project({
    specs: [specText({ allow: ['src/**'], verifyTest: 'echo "assert: src/never missing"; exit 1' })],
    scenario: { iterations: [1, 2, 3, 4, 5].map((n) => [{ write: 'src/value.txt', content: `attempt ${n}` }]) },
  });
  try {
    const r = await run(p);
    assert.equal(r.exitCode, 2, r.message);
    const s = await state(p);
    assert.equal(s.breakerReason, 'stall');
    assert.equal(s.specs['SPEC-001'].iterations, 4, 'first signature, then three repeats');
  } finally {
    await p.cleanup();
  }
});

test('tamper exits 2 with breakerReason tamper', async () => {
  const p = await project({ scenario: { iterations: [[{ git: ['config', 'alias.t', 'status'] }]] } });
  try {
    const r = await run(p);
    assert.equal(r.exitCode, 2);
    const s = await state(p);
    assert.equal(s.status, 'breaker');
    assert.equal(s.breakerReason, 'tamper');
  } finally {
    await p.cleanup();
  }
});

test('unknown usage warns and does not block', async () => {
  const p = await project({ budget: { max_usd: 0.01, max_tokens: 1 }, scenario: { iterations: [[{ write: 'src/value.txt', content: 'no' }], [{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    const lines = /** @type {string[]} */ ([]);
    const r = await run(p, lines);
    assert.equal(r.exitCode, 4, r.message);
    assert.ok(lines.some((l) => /usage unknown/.test(l)));
  } finally {
    await p.cleanup();
  }
});

test('budgets of a round count from roundStart', async () => {
  const p = await project({ budget: { max_iterations: 2, stall_limit: 9 }, scenario: { iterations: [[{ write: 'src/value.txt', content: 'one' }], [{ write: 'src/value.txt', content: 'two' }], [{ write: 'src/value.txt', content: 'three' }]] } });
  try {
    const s = newState({ goalId: 'GOAL-test', branch: 'main', runOptions: { goalPath: 'specs/GOAL.json', targetSpec: null, adapter: null, maxIterations: null, maxUsd: null } });
    s.status = 'idle';
    s.specs['SPEC-001'] = { ...newSpecState(), round: 2, roundStart: { iterations: 5, tokens: 0, costUsd: 0 }, iterations: 5 };
    await createStore(p.dir).writeState(s);
    const r = await run(p);
    assert.equal(r.exitCode, 2, r.message);
    const after = await state(p);
    assert.equal(after.breakerReason, 'max_iterations');
    assert.equal(after.specs['SPEC-001'].iterations, 7, 'two more failures in round 2');
  } finally {
    await p.cleanup();
  }
});

test('repeated pre-commit retries trip max_iterations and stall', async () => {
  const p = await project({ budget: { max_iterations: 3 }, scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    const hook = join(p.dir, '.git', 'hooks', 'pre-commit');
    await writeFile(hook, '#!/bin/sh\nif git diff --cached --name-only | grep -q src/value.txt; then echo "value.txt is never good enough"; exit 1; fi\n');
    await chmod(hook, 0o755);
    const r = await run(p);
    assert.equal(r.exitCode, 2, r.message);
    const s = await state(p);
    assert.ok(['max_iterations', 'stall'].includes(String(s.breakerReason)));
    assert.ok(s.specs['SPEC-001'].stallCount >= 1);
  } finally {
    await p.cleanup();
  }
});

test('a continued run over the goal budget does not start a reopened spec', async () => {
  const p = await project({
    goal: { id: 'GOAL-test', budget: { max_usd: 5 }, specs: ['SPEC-001'] },
    scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] },
  });
  try {
    const s = newState({ goalId: 'GOAL-test', branch: 'main', runOptions: { goalPath: 'specs/GOAL.json', targetSpec: null, adapter: null, maxIterations: null, maxUsd: null } });
    s.status = 'idle';
    s.totals = { iterations: 4, tokens: 0, costUsd: 9 };
    s.specs['SPEC-001'] = { ...newSpecState(), round: 2, roundStart: { iterations: 4, tokens: 0, costUsd: 9 }, iterations: 4, costUsd: 9 };
    await createStore(p.dir).writeState(s);
    const r = await run(p);
    assert.equal(r.exitCode, 2, r.message);
    const after = await state(p);
    assert.equal(after.breakerReason, 'max_usd');
    assert.equal(after.currentSpec, 'SPEC-001');
    assert.equal(after.specs['SPEC-001'].iterations, 4);
  } finally {
    await p.cleanup();
  }
});
