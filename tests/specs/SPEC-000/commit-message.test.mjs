import { test } from 'node:test';
import assert from 'node:assert/strict';
import { truncateHeader, wrapText, buildClosureMessage, buildVerdictMessage, describeUsage } from '../../../packages/core/src/commit-message.mjs';
import { parseSpec } from '../../../packages/core/src/spec-parser.mjs';
import { specText } from '../../helpers/spec-text.mjs';

/** @param {Parameters<typeof specText>[0]} [o] */
const fm = (o) => parseSpec(specText(o)).frontmatter;

const usage = { round: 2, iterations: 3, tokens: 1500, costUsd: 0.42, nullUsage: { tokens: 0, costUsd: 0 } };

test('closure header lowercases the title, applies scope and truncates to 100', () => {
  const m = buildClosureMessage({ frontmatter: fm({ title: 'External Auditor gate', commit: { type: 'feat', scope: 'core' } }), configTrailers: {}, ...usage });
  assert.equal(m.split('\n')[0], 'feat(core): external Auditor gate');
  const noScope = buildClosureMessage({ frontmatter: fm({ title: 'Fix it', commit: { type: 'fix' } }), configTrailers: {}, ...usage });
  assert.equal(noScope.split('\n')[0], 'fix: fix it');
  const long = buildClosureMessage({ frontmatter: fm({ title: 'A'.repeat(150) }), configTrailers: {}, ...usage });
  assert.equal(long.split('\n')[0].length, 100);
  assert.equal(truncateHeader('short'), 'short');
  assert.equal(truncateHeader('x'.repeat(120), 50).length, 50);
  assert.equal(truncateHeader(`${'a'.repeat(98)}  tail`), 'a'.repeat(98), 'no trailing spaces after truncation');
});

test('closure trailers come in the fixed order with round-only usage', () => {
  const m = buildClosureMessage({
    frontmatter: fm({ commit: { type: 'feat', trailers: { 'Changelog-IT': 'new gate' } } }),
    configTrailers: { 'Team-Ticket': 'NY-1' },
    ...usage,
  });
  const lines = m.split('\n');
  assert.equal(lines[1], '');
  assert.deepEqual(lines.slice(2).filter(Boolean), [
    'Changelog-IT: new gate',
    'Team-Ticket: NY-1',
    'Nyitl-Spec: SPEC-001',
    'Nyitl-Round: 2',
    'Nyitl-Iterations: 3',
    'Nyitl-Tokens: 1500',
    'Nyitl-Cost-USD: 0.42',
  ]);
  assert.ok(m.endsWith('\n'));
});

test('a spec trailer overrides the config default of the same key, whatever its case', () => {
  const m = buildClosureMessage({
    frontmatter: fm({ commit: { type: 'feat', trailers: { 'Changelog-IT': 'from the spec' } } }),
    configTrailers: { 'changelog-it': 'the default', Team: 'core' },
    ...usage,
  });
  const lines = m.split('\n');
  assert.deepEqual(lines.filter((l) => /^changelog-it:/i.test(l)), ['Changelog-IT: from the spec']);
  assert.ok(lines.includes('Team: core'));
});

test('describeUsage applies the trailer rule to each field on its own', () => {
  assert.deepEqual(describeUsage({ iterations: 0, tokens: 0, costUsd: 0 }), { tokens: '0 tokens', cost: '$0.00' });
  assert.deepEqual(describeUsage({ iterations: 2, tokens: 1500, costUsd: 0.4242 }), { tokens: '1500 tokens', cost: '$0.42' });
  assert.deepEqual(
    describeUsage({ iterations: 2, tokens: 0, costUsd: 0.5, nullUsage: { tokens: 2, costUsd: 0 }, partialUsage: { tokens: 0, costUsd: 1 } }),
    { tokens: 'unknown tokens', cost: '$0.50 (partial)' },
  );
  assert.deepEqual(describeUsage({ iterations: 3, tokens: 10, costUsd: 0, nullUsage: { tokens: 1, costUsd: 3 } }), { tokens: '10 (partial) tokens', cost: 'cost unknown' });
});

test('usage trailers read unknown, partial or exact', () => {
  const base = { frontmatter: fm(), configTrailers: {}, round: 1, iterations: 2 };
  const unknown = buildClosureMessage({ ...base, tokens: 0, costUsd: 0, nullUsage: { tokens: 2, costUsd: 2 } });
  assert.match(unknown, /^Nyitl-Tokens: unknown$/m);
  assert.match(unknown, /^Nyitl-Cost-USD: unknown$/m);
  const partial = buildClosureMessage({ ...base, tokens: 700, costUsd: 0.1, nullUsage: { tokens: 1, costUsd: 0 } });
  assert.match(partial, /^Nyitl-Tokens: 700 \(partial\)$/m);
  assert.match(partial, /^Nyitl-Cost-USD: 0.1$/m);
  const tiny = buildClosureMessage({ ...base, tokens: 5, costUsd: 0.123456789, nullUsage: { tokens: 0, costUsd: 0 } });
  assert.match(tiny, /^Nyitl-Cost-USD: 0.1235$/m);
});

test('verdict message: pass without note has no body; fail wraps the note at 80; reopened trailers repeat', () => {
  const pass = buildVerdictMessage({ frontmatter: fm({ commit: { type: 'feat', scope: 'core' } }), configTrailers: { 'Team-Ticket': 'NY-1' }, specId: 'SPEC-001', round: 1, verdict: 'pass', note: '', by: 'Ann Owner <ann@example.com>', reopened: [] });
  assert.equal(pass, [
    'chore(core): verify SPEC-001',
    '',
    'Team-Ticket: NY-1',
    'Nyitl-Spec: SPEC-001',
    'Nyitl-Round: 1',
    'Nyitl-Verification: pass',
    'Nyitl-Verified-By: Ann Owner <ann@example.com>',
    '',
  ].join('\n'));
  const note = 'The login button does nothing on Safari when the session cookie has expired, and the error message is not shown at all to the user.\nSecond line stays.';
  const fail = buildVerdictMessage({ frontmatter: fm({ commit: { type: 'feat', scope: 'core' } }), configTrailers: {}, specId: 'SPEC-001', round: 2, verdict: 'fail', note, by: 'Ann <a@x>', reopened: ['SPEC-004', 'SPEC-005'] });
  const lines = fail.split('\n');
  assert.equal(lines[0], 'chore(core): reopen SPEC-001 after human verification');
  assert.equal(lines[1], '');
  const body = lines.slice(2, lines.indexOf('', 2));
  assert.ok(body.every((l) => l.length <= 80), body.join('|'));
  assert.equal(body.join(' ').replace(' Second line stays.', '\nSecond line stays.'), note);
  assert.deepEqual(lines.filter((l) => l.startsWith('Nyitl-Reopened: ')), ['Nyitl-Reopened: SPEC-004', 'Nyitl-Reopened: SPEC-005']);
  assert.match(fail, /^Nyitl-Verification: fail$/m);
  assert.equal(wrapText('a '.repeat(50).trim(), 10).split('\n').every((l) => l.length <= 10), true);
  assert.equal(wrapText('x'.repeat(100), 80), 'x'.repeat(100), 'a single long word is not split');
});

test('verdict header is truncated to 100 and the spec trailers stay out of it', () => {
  const frontmatter = fm({ commit: { type: 'feat', scope: 's'.repeat(120), trailers: { 'Changelog-IT': 'feature only' } } });
  for (const verdict of /** @type {const} */ (['pass', 'fail'])) {
    const m = buildVerdictMessage({ frontmatter, configTrailers: { 'Team-Ticket': 'NY-1' }, specId: 'SPEC-001', round: 1, verdict, note: 'seen', by: 'A <a@x>', reopened: [] });
    const header = m.split('\n')[0];
    assert.equal(header.length, 100, verdict);
    assert.ok(header.startsWith('chore(sss'), verdict);
    assert.match(m, /^Team-Ticket: NY-1$/m, 'the config trailers are kept');
    assert.doesNotMatch(m, /Changelog-IT/, 'a spec trailer describes the feature, not the verdict');
  }
});

test('verdict header has no scope when the spec has none', () => {
  const m = buildVerdictMessage({ frontmatter: fm({ commit: { type: 'feat' } }), configTrailers: {}, specId: 'SPEC-003', round: 1, verdict: 'pass', note: 'Looks right.', by: 'A <a@x>', reopened: [] });
  assert.equal(m.split('\n')[0], 'chore: verify SPEC-003');
  assert.equal(m.split('\n')[2], 'Looks right.');
});

test('an iteration whose figure is only partly known makes the trailer partial, never unknown', () => {
  const base = { frontmatter: fm(), configTrailers: {}, round: 1, iterations: 1, nullUsage: { tokens: 0, costUsd: 0 } };
  const m = buildClosureMessage({ ...base, tokens: 15, costUsd: 0.01, partialUsage: { tokens: 1, costUsd: 1 } });
  assert.match(m, /^Nyitl-Tokens: 15 \(partial\)$/m);
  assert.match(m, /^Nyitl-Cost-USD: 0.01 \(partial\)$/m);
  assert.match(buildClosureMessage({ ...base, tokens: 15, costUsd: 0.01 }), /^Nyitl-Tokens: 15$/m, 'partialUsage is optional');
});
