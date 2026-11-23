import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { normalizeOutput, failureSignature } from '../../../packages/core/src/signature.mjs';

/**
 * @param {string} name
 * @param {'pass'|'fail'|'skip'} status
 * @param {Partial<import('../../../packages/core/src/types.mjs').GateResult>} [o]
 * @returns {import('../../../packages/core/src/types.mjs').GateResult}
 */
const gate = (name, status, o = {}) => ({ name, status, details: '', ...o });

test('signatures ignore durations, timestamps and temp paths', () => {
  const esc = String.fromCharCode(27);
  const a = `${esc}[31mnot ok 1 - adds numbers (12.5ms)${esc}[0m\n2026-11-23T10:00:00.123Z Error: boom at /tmp/abc/x.mjs:3\nfail in ${tmpdir()}/nyitl-1/y.mjs after 3s`;
  const b = `not ok 1 - adds numbers (7ms)\n2026-11-24T11:22:33Z Error: boom at /private/var/folders/zz/T/x.mjs:3\nfail in ${tmpdir()}/nyitl-2/y.mjs after 14 s`;
  assert.equal(normalizeOutput(a), normalizeOutput(b));
  const sa = failureSignature([gate('test', 'fail', { output: a, exitCode: 1 })], []);
  const sb = failureSignature([gate('test', 'fail', { output: b, exitCode: 1 })], []);
  assert.equal(sa, sb);
  assert.notEqual(sa, failureSignature([gate('test', 'fail', { output: a.replace('boom', 'bang'), exitCode: 1 })], []));
  assert.notEqual(sa, failureSignature([gate('test', 'fail', { output: a, exitCode: 2 })], []));
  const expectedBody = normalizeOutput(a);
  assert.equal(sa, createHash('sha256').update(`test:1:${expectedBody}`).digest('hex'));
});

test('verify-side-effects outranks test', () => {
  const vse = gate('verify-side-effects', 'fail', { details: 'locked file rewritten' });
  const testFail = gate('test', 'fail', { output: 'not ok 1', exitCode: 1 });
  const violations = [{ path: 'tests/a.test.mjs', rule: /** @type {const} */ ('locked-modified') }];
  const both = failureSignature([gate('scope', 'pass'), gate('builder', 'pass'), testFail, vse], violations);
  assert.equal(both, failureSignature([vse], violations));
  assert.notEqual(both, failureSignature([testFail], violations));
  assert.equal(failureSignature([gate('scope', 'pass'), gate('test', 'pass')], []), null);
});

test('scope signature depends only on sorted violations', () => {
  /** @type {import('../../../packages/core/src/types.mjs').Violation[]} */
  const v1 = [{ path: 'b.md', rule: 'outside-allow' }, { path: 'a.md', rule: 'deny' }, { path: null, rule: 'agent-commit' }];
  const v2 = [v1[2], v1[0], v1[1]];
  const s1 = failureSignature([gate('scope', 'fail', { details: '3 violations', output: 'one' })], v1);
  const s2 = failureSignature([gate('scope', 'fail', { details: 'different', output: 'two' })], v2);
  assert.equal(s1, s2);
  assert.notEqual(s1, failureSignature([gate('scope', 'fail')], [v1[0]]));
});

test('fallback uses the last 20 lines', () => {
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
  const base = normalizeOutput(lines.join('\n'));
  assert.equal(base.split('\n').length, 20);
  assert.equal(base.split('\n')[0], 'line 10');
  const early = [...lines];
  early[5] = 'changed early';
  const late = [...lines];
  late[25] = 'changed late';
  const sig = (/** @type {string[]} */ l) => failureSignature([gate('custom', 'fail', { output: l.join('\n') })], []);
  assert.equal(sig(lines), sig(early));
  assert.notEqual(sig(lines), sig(late));
});

test('only error-like lines are kept when there are some', () => {
  assert.equal(normalizeOutput('compiling\nsrc/a.ts(3,1): error TS2322: bad\nok 2 - fine\n✖ 1 failing\nAssertionError: expected 1\ndone'), 'src/a.ts(3,1): error TS2322: bad\n✖ 1 failing\nAssertionError: expected 1');
});

test('gates without output differ by details', () => {
  const a = failureSignature([gate('builder', 'fail', { details: 'timeout after 1200000 ms of silence' })], []);
  const b = failureSignature([gate('builder', 'fail', { details: 'exit code 1' })], []);
  assert.notEqual(a, b);
  assert.equal(a, failureSignature([gate('builder', 'fail', { details: 'timeout after 1200000 ms of silence', output: '' })], []));
});
