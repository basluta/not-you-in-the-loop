import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, chmod, readFile, mkdtemp, rm, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeProject } from '../../helpers/repo.mjs';
import { specText } from '../../helpers/spec-text.mjs';
import { runGoal, resumeGoal, checkSpecBudget, checkGoalBudget, updateStall } from '../../../packages/core/src/goal-runner.mjs';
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
  await p.write('nyitl.config.mjs', `import { writeFileSync } from 'node:fs';\n${source.replace('export default {', `export default {\n  hooks: { onBreaker: (ctx, reason) => { writeFileSync(${JSON.stringify(probe)}, JSON.stringify({ reason, spec: ctx.spec, status: ctx.state.status })); throw new Error('notifier down'); } },`)}`);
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
  updateStall(s, { postScopeTree: 'T4', preIterTree: 'T3', signature: null });
  updateStall(s, { postScopeTree: 'T5', preIterTree: 'T4', signature: null });
  assert.equal(s.stallCount, 0, 'two unknown signatures are not a repeat');
});

test('USD budgets trip exactly at the limit despite floating-point drift', () => {
  const usd = { ...newSpecState(), roundStart: { iterations: 0, tokens: 0, costUsd: 0.2 }, costUsd: 0.7 };
  assert.equal(checkSpecBudget(usd, { ...budget, max_usd: 0.5 }), 'max_usd');
  const g = newState({ goalId: 'G', branch: 'b', runOptions: /** @type {any} */ ({}) });
  g.totals = { iterations: 2, tokens: 0, costUsd: 0.1 + 0.7 };
  assert.equal(checkGoalBudget(g, { max_tokens: null, max_usd: 0.8 }), 'max_usd');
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
    assert.deepEqual(JSON.parse(await readFile(probe, 'utf8')), { reason: 'max_iterations', spec: 'SPEC-001', status: 'breaker' });
    assert.ok(lines.some((l) => /onBreaker/.test(l) && /notifier down/.test(l)));
    const receipt = JSON.parse(await readFile(join(createStore(p.dir).paths.receipts('SPEC-001'), '0002.json'), 'utf8'));
    assert.equal(receipt.verdict, 'fail');
    assert.ok(receipt.warnings.includes('hook onBreaker failed: notifier down'), 'the receipt that tripped the breaker keeps the hook failure');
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
  const probeDir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-probe-')));
  const probe = join(probeDir, 'reason');
  const p = await project({ scenario: { iterations: [[{ git: ['config', 'alias.t', 'status'] }]] } });
  try {
    await withBreakerProbe(p, probe);
    const r = await run(p);
    assert.equal(JSON.parse(await readFile(probe, 'utf8')).reason, 'tamper');
    assert.equal(r.exitCode, 2);
    const s = await state(p);
    assert.equal(s.status, 'breaker');
    assert.equal(s.breakerReason, 'tamper');
    const receipt = JSON.parse(await readFile(join(createStore(p.dir).paths.receipts('SPEC-001'), '0001.json'), 'utf8'));
    assert.equal(receipt.verdict, 'breaker');
    assert.ok(receipt.warnings.includes('hook onBreaker failed: notifier down'));
    assert.equal(existsSync(join(p.dir, '.nyitl', 'run.lock')), false);
  } finally {
    await p.cleanup();
    await rm(probeDir, { recursive: true, force: true });
  }
});

test('max_tokens counts cache tokens per spec, and gate usage toward the goal', async () => {
  const p = await project({ budget: { max_tokens: 100, stall_limit: 9 }, scenario: { iterations: [[{ write: 'src/value.txt', content: 'no' }, { usage: { inputTokens: 10, outputTokens: 10, cacheTokens: 90, costUsd: 0 } }], [{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    const r = await run(p);
    assert.equal(r.exitCode, 2, r.message);
    const s = await state(p);
    assert.equal(s.breakerReason, 'max_tokens');
    assert.deepEqual([s.specs['SPEC-001'].iterations, s.specs['SPEC-001'].tokens], [1, 110], 'without the cache tokens the spec would be under budget');
  } finally {
    await p.cleanup();
  }
  const q = await project({
    specs: [
      specText({ id: 'SPEC-001', allow: ['src/one/**'], verifyTest: 'test -f src/one/done' }),
      specText({ id: 'SPEC-002', allow: ['src/two/**'], verifyTest: 'test -f src/two/done', dependsOn: ['SPEC-001'] }),
    ],
    goal: { id: 'GOAL-test', budget: { max_tokens: 50 }, specs: ['SPEC-001', 'SPEC-002'] },
    scenario: { iterations: [[{ write: 'src/one/done', content: '1' }, { usage: { inputTokens: 5, outputTokens: 5, costUsd: 0 } }], [{ write: 'src/two/done', content: '2' }]] },
  });
  try {
    /** @type {import('../../../packages/core/src/types.mjs').Gate} */
    const auditorGate = { name: 'auditor', run: async () => ({ status: 'pass', details: 'spy', usage: { inputTokens: 100, outputTokens: 0, cacheTokens: null, costUsd: 0 } }) };
    const r = await runGoal({ cwd: q.dir, log: () => {}, deps: { auditorGate } });
    assert.equal(r.exitCode, 2, r.message);
    const s = await state(q);
    assert.equal(s.breakerReason, 'max_tokens');
    assert.equal(s.totals.tokens, 110, 'the auditor tokens count');
    assert.deepEqual([s.specs['SPEC-001'].status, s.specs['SPEC-001'].tokens], ['built', 110], 'the passing spec still closes, with the gate tokens');
    assert.equal(s.specs['SPEC-002'].iterations, 0, 'the next spec never started');
  } finally {
    await q.cleanup();
  }
});

test('budget precedence at run time: CLI over spec over config, GOAL.json over config', async () => {
  const failing = { iterations: [1, 2, 3, 4].map((n) => [{ write: 'src/value.txt', content: `attempt ${n}` }]) };
  for (const [maxIterations, expected] of /** @type {const} */ ([[null, 2], [3, 3]])) {
    const p = await makeProject({
      specs: [specText({ allow: ['src/**'], verifyTest: OK, budget: { max_iterations: 2, stall_limit: 9 } })],
      config: { budget: { max_iterations: 1 } },
      scenario: failing,
    });
    try {
      const r = await runGoal({ cwd: p.dir, maxIterations, log: () => {} });
      assert.equal(r.exitCode, 2, r.message);
      assert.equal((await state(p)).breakerReason, 'max_iterations');
      assert.equal((await state(p)).specs['SPEC-001'].iterations, expected, `--max-iterations ${maxIterations}`);
    } finally {
      await p.cleanup();
    }
  }
  // SPEC-001 spends $6; each case says whether the goal cap stops SPEC-002.
  for (const [label, goalBudget, configBudget, maxUsd, expected] of /** @type {const} */ ([
    ['the goal file lowers the config default', { max_usd: 5 }, { max_usd: 100 }, null, 2],
    ['the config default alone counts', undefined, { max_usd: 5 }, null, 2],
    ['the goal file raises the config default', { max_usd: 10 }, { max_usd: 5 }, null, 4],
    ['--max-usd raises the goal file', { max_usd: 5 }, {}, 10, 4],
  ])) {
    const q = await makeProject({
      specs: [
        specText({ id: 'SPEC-001', allow: ['src/one/**'], verifyTest: 'test -f src/one/done' }),
        specText({ id: 'SPEC-002', allow: ['src/two/**'], verifyTest: 'test -f src/two/done', dependsOn: ['SPEC-001'] }),
      ],
      goal: { id: 'GOAL-test', ...(goalBudget ? { budget: goalBudget } : {}), specs: ['SPEC-001', 'SPEC-002'] },
      config: { goalBudget: configBudget },
      scenario: { iterations: [[{ write: 'src/one/done', content: '1' }, { usage: { costUsd: 6 } }], [{ write: 'src/two/done', content: '2' }]] },
    });
    try {
      const r = await runGoal({ cwd: q.dir, maxUsd, log: () => {} });
      assert.equal(r.exitCode, expected, `${label}: ${r.message}`);
      if (expected === 2) assert.equal((await state(q)).breakerReason, 'max_usd', label);
    } finally {
      await q.cleanup();
    }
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

test('repeated pre-commit retries trip max_iterations', async () => {
  const p = await project({ budget: { max_iterations: 2, stall_limit: 9 }, scenario: { iterations: [1, 2, 3].map((n) => [{ write: 'src/value.txt', content: 'ok' }, { write: 'src/other.txt', content: `attempt ${n}` }]) } });
  try {
    const hook = join(p.dir, '.git', 'hooks', 'pre-commit');
    await writeFile(hook, '#!/bin/sh\nif git diff --cached --name-only | grep -q src/value.txt; then echo "value.txt is never good enough"; exit 1; fi\n');
    await chmod(hook, 0o755);
    const r = await run(p);
    assert.equal(r.exitCode, 2, r.message);
    const s = await state(p);
    assert.equal(s.breakerReason, 'max_iterations');
    assert.equal(s.specs['SPEC-001'].iterations, 2);
  } finally {
    await p.cleanup();
  }
});

test('repeated pre-commit retries with progress trip stall on the repeated signature', async () => {
  const p = await project({ budget: { max_iterations: 8, stall_limit: 2 }, scenario: { iterations: [1, 2, 3, 4].map((n) => [{ write: 'src/value.txt', content: 'ok' }, { write: 'src/other.txt', content: `attempt ${n}` }]) } });
  try {
    const hook = join(p.dir, '.git', 'hooks', 'pre-commit');
    await writeFile(hook, '#!/bin/sh\nif git diff --cached --name-only | grep -q src/value.txt; then echo "value.txt is never good enough"; exit 1; fi\n');
    await chmod(hook, 0o755);
    const r = await run(p);
    assert.equal(r.exitCode, 2, r.message);
    const s = await state(p);
    assert.equal(s.breakerReason, 'stall');
    assert.equal(s.specs['SPEC-001'].iterations, 3);
  } finally {
    await p.cleanup();
  }
});

test('the goal budget trips after a failure, and the CLI --max-usd counts', async () => {
  const p = await project({ budget: { max_usd: 100 }, scenario: { iterations: [[{ write: 'src/value.txt', content: 'no' }, { usage: { costUsd: 3 } }]] } });
  try {
    const r = await runGoal({ cwd: p.dir, maxUsd: 2, log: () => {} });
    assert.equal(r.exitCode, 2, r.message);
    const s = await state(p);
    assert.equal(s.breakerReason, 'max_usd');
    assert.equal(s.specs['SPEC-001'].iterations, 1);
  } finally {
    await p.cleanup();
  }
});

test('stall counts iterations whose only changes Scope reverted', async () => {
  const p = await project({ budget: { stall_limit: 2 }, scenario: { iterations: [[{ write: 'src/value.txt', content: 'no' }], [{ write: 'docs/a.txt', content: '1' }], [{ write: 'docs/b.txt', content: '2' }], [{ write: 'docs/c.txt', content: '3' }]] } });
  try {
    const r = await run(p);
    assert.equal(r.exitCode, 2, r.message);
    const s = await state(p);
    assert.equal(s.breakerReason, 'stall');
    assert.equal(s.specs['SPEC-001'].iterations, 3, 'iterations 2 and 3 changed nothing that survived Scope');
  } finally {
    await p.cleanup();
  }
});

test('a pre-spec goal breaker is checked again on resume, and sets baseSha once the budget allows', async () => {
  const p = await project({
    specs: [
      specText({ id: 'SPEC-001', allow: ['src/one/**'], verifyTest: 'test -f src/one/done' }),
      specText({ id: 'SPEC-002', allow: ['src/two/**'], verifyTest: 'test -f src/two/done', dependsOn: ['SPEC-001'] }),
    ],
    goal: { id: 'GOAL-test', budget: { max_usd: 5 }, specs: ['SPEC-001', 'SPEC-002'] },
    scenario: { iterations: [[{ write: 'src/one/done', content: '1' }, { usage: { costUsd: 6 } }], [{ write: 'src/two/done', content: '2' }]] },
  });
  try {
    assert.equal((await run(p)).exitCode, 2);
    const still = await resumeGoal({ cwd: p.dir, log: () => {} });
    assert.equal(still.exitCode, 2, still.message);
    assert.equal((await state(p)).specs['SPEC-002'].iterations, 0, 'no iteration while still over budget');
    const r = await resumeGoal({ cwd: p.dir, maxUsd: 20, log: () => {} });
    assert.equal(r.exitCode, 4, r.message);
    const s = await state(p);
    assert.match(String(s.specs['SPEC-002'].baseSha), /^[0-9a-f]{40}$/);
    assert.match(await p.read('specs/SPEC-002.md'), /^status: built$/m);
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

test('resume after a budget breaker does not start another iteration over the same budget', async () => {
  const p = await project({ budget: { max_iterations: 1 }, scenario: { iterations: [[{ write: 'src/value.txt', content: 'bad' }]] } });
  try {
    assert.equal((await run(p)).exitCode, 2);
    assert.equal((await state(p)).breakerReason, 'max_iterations');
    const again = await resumeGoal({ cwd: p.dir, log: () => {} });
    assert.equal(again.exitCode, 2, again.message);
    const s = await state(p);
    assert.equal(s.breakerReason, 'max_iterations');
    assert.equal(s.specs['SPEC-001'].iterations, 1, 'no iteration ran over the budget');
    assert.equal(await readFile(`${p.scenarioPath}.count`, 'utf8'), '1', 'the builder was not called again');
  } finally {
    await p.cleanup();
  }
});

test('a builder that replaces .nyitl/receipts with a file trips the tamper breaker, not a failure', async () => {
  const p = await project({ scenario: { iterations: [[{ delete: '.nyitl/receipts' }, { write: '.nyitl/receipts', content: 'x' }, { write: 'src/value.txt', content: 'ok' }]] } });
  try {
    const r = await run(p);
    assert.equal(r.exitCode, 2, r.message);
    const s = await state(p);
    assert.equal(s.status, 'breaker');
    assert.equal(s.breakerReason, 'tamper');
  } finally {
    await p.cleanup();
  }
});

test('a hook file made unreadable trips the tamper breaker instead of crashing', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root reads any file');
  const p = await project({ scenario: { iterations: [[{ write: '.git/hooks/post-merge', content: '#!/bin/sh\n' }, { exec: ['chmod', '000', '.git/hooks/post-merge'] }, { write: 'src/value.txt', content: 'ok' }]] } });
  try {
    const r = await run(p);
    assert.equal(r.exitCode, 2, r.message);
    assert.equal((await state(p)).breakerReason, 'tamper');
  } finally {
    await chmod(join(p.dir, '.git/hooks/post-merge'), 0o644).catch(() => {});
    await p.cleanup();
  }
});

test('an unreadable file left by the builder in a protected folder fails the Scope gate', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root reads any file');
  const p = await project({ budget: { max_iterations: 1 }, scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }, { write: 'specs/pipe', content: 'x' }, { exec: ['chmod', '000', 'specs/pipe'] }]] } });
  try {
    const r = await run(p);
    assert.notEqual((await state(p)).specs['SPEC-001'].status, 'built', r.message);
    const receipts = await readFile(join(p.dir, '.nyitl/last-receipt.json'), 'utf8');
    assert.match(receipts, /"path": ?"specs\/pipe"/);
    assert.match(receipts, /special-file/);
  } finally {
    await p.cleanup();
  }
});
