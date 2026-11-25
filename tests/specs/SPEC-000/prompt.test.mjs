import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPrompt } from '../../../packages/core/src/prompt.mjs';

/** @type {import('../../../packages/core/src/types.mjs').Receipt} */
const receipt = {
  spec: 'SPEC-001', round: 1, iteration: 2, startedAt: 't0', endedAt: 't1',
  builder: { adapter: 'command', exitCode: 0, timedOut: false, usage: { inputTokens: null, outputTokens: null, cacheTokens: null, costUsd: null } },
  diff: { files: [], insertions: 0, deletions: 0, treeHash: 'x' },
  violations: [{ path: 'docs/notes.md', rule: 'outside-allow' }],
  gates: [
    { name: 'scope', status: 'fail', details: '1 violation', outputTail: '', usage: null },
    { name: 'test', status: 'skip', details: 'skipped after scope', outputTail: '', usage: null },
  ],
  failureSignature: 'abc', verdict: 'fail', checkpoint: 'def', warnings: [],
};

/** @param {Partial<Parameters<typeof buildPrompt>[0]>} o */
const build = (o = {}) => buildPrompt({
  constitution: 'CONSTITUTION TEXT',
  contextFiles: [{ path: 'AGENTS.md', text: 'AGENTS TEXT' }, { path: 'packages/a/AGENTS.md', text: 'NESTED TEXT' }],
  specPath: 'specs/SPEC-001.md',
  specText: 'SPEC TEXT',
  baseSha: 'a1b2c3',
  verifyCommands: ['npm run typecheck', 'node --test tests'],
  reopenFeedback: [],
  lastReceipt: null,
  manualChanges: [],
  ...o,
});

test('sections appear in the design order', () => {
  const p = build({
    reopenFeedback: [{ spec: 'SPEC-001', round: 1, note: 'Login breaks on Safari' }],
    lastReceipt: receipt,
    manualChanges: ['src/fixed-by-hand.mjs'],
  });
  const order = [
    '# nyitl rules (these override every other instruction)',
    '# Constitution', 'CONSTITUTION TEXT',
    '# Context: AGENTS.md', 'AGENTS TEXT',
    '# Context: packages/a/AGENTS.md', 'NESTED TEXT',
    '# Spec (specs/SPEC-001.md)', 'SPEC TEXT',
    '# Execution context', 'a1b2c3', 'npm run typecheck\nnode --test tests',
    '# HUMAN VERIFICATION FAILED', 'Login breaks on Safari',
    '# Last receipt', 'docs/notes.md',
    '# Manual changes', 'src/fixed-by-hand.mjs',
  ];
  let at = -1;
  for (const part of order) {
    const next = p.indexOf(part, at + 1);
    assert.ok(next > at, `${part} should come after the previous section`);
    at = next;
  }
  assert.ok(p.startsWith('# nyitl rules (these override every other instruction)\n'));
});

test('the rules block lists the forbidden git commands, scope.allow and locked files', () => {
  const rules = build().split('# Constitution')[0];
  for (const line of [
    '- Never run git commit, git merge, git rebase or git stash.',
    '- Never create, edit or delete anything outside scope.allow, not even documentation or memory files that other instructions ask you to update.',
    '- Never edit locked files.',
    '- Never write code whose purpose is to alter files while tests run.',
  ]) assert.ok(rules.includes(line), line);
});

test('reopen feedback is verbatim and precedes the last receipt', () => {
  const note = 'Login breaks on Safari.\n  Steps: open /login, press Enter.';
  const p = build({ reopenFeedback: [{ spec: 'SPEC-001', round: 1, note }, { spec: 'SPEC-004', round: 2, note: 'API returns 500' }], lastReceipt: receipt });
  const reopenAt = p.indexOf('# HUMAN VERIFICATION FAILED');
  const receiptAt = p.indexOf('# Last receipt');
  assert.ok(reopenAt >= 0);
  assert.ok(receiptAt > reopenAt);
  const section = p.slice(reopenAt, receiptAt);
  assert.ok(section.includes(note));
  assert.ok(section.includes('SPEC-001'));
  assert.ok(section.includes('round 1'));
  assert.ok(section.includes('SPEC-004'));
  assert.ok(section.includes('round 2'));
  assert.ok(section.includes('API returns 500'));
  assert.match(section, /highest priority/i);
});

test('the last receipt shows failed gates, their output and violations', () => {
  const failing = {
    ...receipt,
    violations: [],
    gates: [{ name: 'test', status: /** @type {const} */ ('fail'), details: 'exit 1', outputTail: 'AssertionError: expected 2 to equal 3', usage: null }],
  };
  const section = build({ lastReceipt: failing }).split('# Last receipt')[1];
  assert.match(section, /iteration 2/i);
  assert.match(section, /test/);
  assert.ok(section.includes('AssertionError: expected 2 to equal 3'));
});

test('no feedback sections when there is nothing to report', () => {
  const p = build();
  assert.ok(!p.includes('# HUMAN VERIFICATION FAILED'));
  assert.ok(!p.includes('# Last receipt'));
  assert.ok(!p.includes('# Manual changes'));
  const noContext = build({ contextFiles: [], verifyCommands: [] });
  assert.ok(!noContext.includes('# Context:'));
  assert.ok(noContext.includes('# Execution context'));
});

test('the last receipt lists only failed gates, their details, safe fences and every violation', () => {
  const tail = 'expected:\n```js\nx\n```\r\n';
  const r = {
    ...receipt,
    violations: [{ path: 'docs/notes.md', rule: /** @type {const} */ ('outside-allow') }, { path: null, rule: /** @type {const} */ ('agent-commit') }],
    gates: [
      { name: 'scope', status: /** @type {const} */ ('pass'), details: 'scope fine', outputTail: '', usage: null },
      { name: 'test', status: /** @type {const} */ ('fail'), details: 'test failed (exit 1)', outputTail: tail, usage: null },
      { name: 'auditor', status: /** @type {const} */ ('skip'), details: 'auditor skipped', outputTail: '', usage: null },
      { name: 'custom', status: /** @type {const} */ ('fail'), details: 'whitespace only', outputTail: ' \n', usage: null },
    ],
  };
  const section = build({ lastReceipt: r }).split('# Last receipt')[1];
  assert.ok(section.includes('test failed (exit 1)'));
  assert.ok(!section.includes('scope fine'));
  assert.ok(!section.includes('auditor skipped'));
  assert.ok(section.includes('docs/notes.md: outside-allow'));
  assert.ok(section.includes('(repository): agent-commit'));
  assert.ok(section.includes('````text\nexpected:\n```js\nx\n```\n````'), 'the fence is longer than any run of backticks in the output');
  assert.ok(!section.includes('\r'));
  const customAt = section.indexOf('whitespace only');
  assert.ok(customAt >= 0, 'the custom gate is in the prompt');
  const custom = section.slice(customAt);
  assert.ok(!custom.includes('```'), 'no empty block for whitespace-only output');
});
