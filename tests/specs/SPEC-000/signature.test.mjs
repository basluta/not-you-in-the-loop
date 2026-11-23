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
  const a = failureSignature([gate('builder', 'fail', { details: 'timeout after 1200000 ms of silence', exitCode: null })], []);
  const b = failureSignature([gate('builder', 'fail', { details: 'killed: the adapter process vanished', exitCode: null })], []);
  assert.notEqual(a, b);
  assert.equal(a, failureSignature([gate('builder', 'fail', { details: 'timeout after 1200000 ms of silence', output: '' })], []));
});

test('only real temp paths are stripped; project paths and versions are kept', () => {
  assert.notEqual(normalizeOutput('Error at /repo/tmp/a.mjs:1'), normalizeOutput('Error at /repo/tmp/b.mjs:2'));
  assert.notEqual(normalizeOutput('Error in src/tmpfile.mjs:10'), normalizeOutput('Error in src/tmpl.mjs:20'));
  assert.equal(normalizeOutput('Error at /private/tmp/x/a.mjs:1'), normalizeOutput('Error at /tmp/y/b.mjs:9'));
  assert.equal(normalizeOutput('Error at file:///tmp/x/a.mjs:1'), normalizeOutput('Error at file:///private/var/folders/q/b.mjs:2'));
  const saved = process.env.TMPDIR;
  try {
    process.env.TMPDIR = '/custom/scratch';
    assert.equal(normalizeOutput('Error at /custom/scratch/run-1/a.mjs:3'), normalizeOutput('Error at /custom/scratch/run-2/a.mjs:4'));
    assert.notEqual(normalizeOutput('Error at /custom/scratchpad/a.mjs:3'), normalizeOutput('Error at /custom/scratchpad/b.mjs:3'));
  } finally {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
  }
  assert.notEqual(normalizeOutput('Error: v2s failed'), normalizeOutput('Error: v3s failed'));
  assert.notEqual(normalizeOutput('Error: version 1.2.3s'), normalizeOutput('Error: version 1.2.4s'));
});

test('colon CSI and OSC hyperlinks are stripped', () => {
  const esc = String.fromCharCode(27);
  const bel = String.fromCharCode(7);
  assert.equal(normalizeOutput(`${esc}[38:5:196mError: red${esc}[0m`), 'Error: red');
  assert.equal(normalizeOutput(`${esc}]8;;https://x.test${bel}Error: link${esc}]8;;${bel}`), 'Error: link');
  assert.equal(normalizeOutput(`${esc}]8;;https://x.test${esc}\\Error: st${esc}]8;;${esc}\\`), 'Error: st');
});

test('output that normalizes to nothing falls back to details', () => {
  const esc = String.fromCharCode(27);
  const a = failureSignature([gate('test', 'fail', { output: '\n', details: 'first' })], []);
  const b = failureSignature([gate('test', 'fail', { output: `${esc}[0m\n`, details: 'second' })], []);
  assert.notEqual(a, b);
  assert.equal(a, failureSignature([gate('test', 'fail', { details: 'first' })], []));
});

test('the first failed gate is chosen; verify-side-effects hashes its violations', () => {
  const builderFail = gate('builder', 'fail', { details: 'exit 1', exitCode: 1 });
  const scopeFail = gate('scope', 'fail', { details: 'x' });
  const testFail = gate('test', 'fail', { output: 'not ok 1', exitCode: 1 });
  const vse = gate('verify-side-effects', 'fail', { details: 'locked file rewritten' });
  /** @type {import('../../../packages/core/src/types.mjs').Violation[]} */
  const v = [{ path: 'tests/a.test.mjs', rule: 'locked-modified' }, { path: 'b.md', rule: 'outside-allow' }];
  assert.equal(failureSignature([builderFail, testFail], v), failureSignature([builderFail], v));
  assert.equal(failureSignature([scopeFail, testFail, vse], v), failureSignature([scopeFail], v));
  const both = failureSignature([testFail, vse], v);
  assert.equal(both, createHash('sha256').update('verify-side-effects:-:b.md:outside-allow\ntests/a.test.mjs:locked-modified').digest('hex'));
  assert.equal(both, failureSignature([testFail, { ...vse, details: 'other words' }], [v[1], v[0]]));
  assert.notEqual(both, failureSignature([testFail, vse], [v[0]]));
});
