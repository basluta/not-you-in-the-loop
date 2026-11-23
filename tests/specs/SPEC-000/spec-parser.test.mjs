import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSpec, rewriteStatusLine, SpecParseError } from '../../../packages/core/src/spec-parser.mjs';
import { specText } from '../../helpers/spec-text.mjs';

/** @param {string} field */
const fieldError = (field) => (/** @type {any} */ e) => e instanceof SpecParseError && e.field === field;

test('classifies EARS forms using only text before SHALL', () => {
  const reqs = [
    'THE SYSTEM SHALL work.',
    'WHEN a run starts, THE SYSTEM SHALL take the lock.',
    'WHILE paused, THE SYSTEM SHALL keep the work.',
    'IF the builder crashes, THEN THE SYSTEM SHALL run Scope.',
    'WHERE a DB is configured, THE SYSTEM SHALL check it.',
    'WHILE paused, WHEN pause is sent again, THE SYSTEM SHALL ignore it.',
    'THE SYSTEM SHALL warn if usage is null',
    'The system shall stop when the budget ends, while idle.',
  ];
  const { requirements } = parseSpec(specText({ requirements: reqs }));
  assert.deepEqual(
    requirements.map((r) => r.kind),
    ['ubiquitous', 'event', 'state', 'unwanted', 'optional', 'complex', 'ubiquitous', 'ubiquitous'],
  );
  assert.equal(requirements[1].id, 'REQ-001-02');
  assert.equal(requirements[1].text, 'WHEN a run starts, THE SYSTEM SHALL take the lock.');
});

test('rejects a requirement without SHALL, a wrong prefix and duplicates', () => {
  assert.throws(
    () => parseSpec(specText({ requirements: ['THE SYSTEM SHALL work.', 'The system works.'] })),
    (/** @type {any} */ e) => e instanceof SpecParseError && e.errors.some((m) => m.includes('REQ-001-02') && /SHALL/.test(m)),
  );
  assert.throws(
    () => parseSpec(specText({ requirements: ['**REQ-002-01** THE SYSTEM SHALL work.'] })),
    (/** @type {any} */ e) => e instanceof SpecParseError && e.errors.some((m) => m.includes('REQ-002-01')),
  );
  assert.throws(
    () => parseSpec(specText({ requirements: ['**REQ-001-01** THE SYSTEM SHALL a.', '**REQ-001-01** THE SYSTEM SHALL b.'] })),
    (/** @type {any} */ e) => e instanceof SpecParseError && e.errors.some((m) => m.includes('REQ-001-01') && /duplicate/i.test(m)),
  );
});

test('records traceability tags', () => {
  const { requirements } = parseSpec(specText({
    requirements: ['THE SYSTEM SHALL a. [core]', 'THE SYSTEM SHALL b. [SPEC-003]', 'THE SYSTEM SHALL c.'],
  }));
  assert.deepEqual(requirements.map((r) => r.tracedTo), ['core', 'SPEC-003', null]);
  assert.equal(requirements[0].text, 'THE SYSTEM SHALL a.');
});

test('names the offending frontmatter field', () => {
  assert.throws(() => parseSpec(specText({ allow: 'src/**' })), fieldError('scope.allow'));
  assert.throws(() => parseSpec(specText({ id: 'SPEC-1' })), fieldError('id'));
  assert.throws(() => parseSpec(specText({ status: 'finished' })), fieldError('status'));
  assert.throws(() => parseSpec(specText({ commit: { type: 'feature' } })), fieldError('commit.type'));
  assert.throws(() => parseSpec(specText({ deny: ['a/{b,c}'] })), fieldError('scope.deny'));
  assert.throws(() => parseSpec(specText({ allow: [] })), fieldError('scope.allow'));
  assert.throws(() => parseSpec(specText({ status: null })), fieldError('status'));
  assert.throws(() => parseSpec(specText({ budget: { max_iterations: 'many' } })), fieldError('budget.max_iterations'));
  assert.throws(() => parseSpec('# no frontmatter\n'), SpecParseError);
});

test('applies frontmatter defaults', () => {
  const { frontmatter } = parseSpec(specText({ commit: null }));
  assert.deepEqual(frontmatter.depends_on, []);
  assert.deepEqual(frontmatter.context_files, []);
  assert.deepEqual(frontmatter.scope.deny, []);
  assert.deepEqual(frontmatter.scope.locked, []);
  assert.deepEqual(frontmatter.commit, { type: 'feat', trailers: {} });
  assert.deepEqual(frontmatter.budget, {});
  const master = parseSpec(specText({ id: 'SPEC-000', kind: 'master', status: null, allow: [], objective: null }));
  assert.equal(master.frontmatter.kind, 'master');
  assert.equal(master.frontmatter.status, undefined);
  assert.equal(master.humanVerification, null);
});

test('requires a complete human verification section once ready', () => {
  for (const status of ['ready', 'built', 'done']) {
    assert.throws(() => parseSpec(specText({ status, objective: null })), fieldError('humanVerification'), status);
    const twice = specText({ status, extraBody: '## Human verification\n\n**Objective:** again' });
    assert.throws(() => parseSpec(twice), fieldError('humanVerification'), status);
    const noObjective = specText({ status, objective: null, extraBody: '## Human verification\n\nI will look at it.' });
    assert.throws(() => parseSpec(noObjective), fieldError('humanVerification'), status);
    const emptyObjective = specText({ status, objective: null, extraBody: '## Human verification\n\n**Objective:**   ' });
    assert.throws(() => parseSpec(emptyObjective), fieldError('humanVerification'), status);
    assert.throws(() => parseSpec(specText({ status, objective: 'TODO' })), fieldError('humanVerification'), status);
  }
  assert.doesNotThrow(() => parseSpec(specText({ status: 'draft', objective: 'TODO' })));
  assert.doesNotThrow(() => parseSpec(specText({ status: 'draft', objective: null })));
  const ok = parseSpec(specText());
  assert.equal(ok.humanVerification?.objective, 'I run it and see it work.');
  assert.match(ok.humanVerification?.text ?? '', /^## Human verification\n\n\*\*Objective:\*\* I run it and see it work\.$/);
});

test('reads a multi-line objective up to the blank line', () => {
  const extra = '**How I will check it:**\n1. step';
  const text = specText({ objective: 'first line\ncontinues here', extraBody: extra });
  assert.equal(parseSpec(text).humanVerification?.objective, 'first line continues here');
});

test('parses CRLF and BOM input', () => {
  const lf = parseSpec(specText({ requirements: ['WHEN x, THE SYSTEM SHALL y. [core]', 'THE SYSTEM SHALL z.'] }));
  const crlfText = '﻿' + specText({ requirements: ['WHEN x, THE SYSTEM SHALL y. [core]', 'THE SYSTEM SHALL z.'], eol: '\r\n' });
  const crlf = parseSpec(crlfText);
  assert.equal(crlf.eol, '\r\n');
  assert.equal(lf.eol, '\n');
  assert.deepEqual(crlf.requirements, lf.requirements);
  assert.deepEqual(crlf.frontmatter, lf.frontmatter);
  assert.equal(crlf.humanVerification?.objective, 'I run it and see it work.');
});

test('rewriteStatusLine changes exactly one line', () => {
  const text = specText({ status: 'built', extraBody: 'status: built' });
  const out = rewriteStatusLine(text, 'built', 'done');
  assert.equal(out, text.replace('status: built\n', 'status: done\n'));
  assert.match(out, /\nstatus: built\n$/);

  const crlf = '﻿' + specText({ status: 'built', eol: '\r\n' });
  assert.equal(rewriteStatusLine(crlf, 'built', 'ready'), crlf.replace('status: built\r\n', 'status: ready\r\n'));

  const quoted = specText().replace('status: ready', 'status: "built"');
  assert.equal(rewriteStatusLine(quoted, 'built', 'done'), quoted.replace('status: "built"', 'status: "done"'));

  const commented = specText().replace('status: ready', 'status: built   # draft | ready | built | done');
  assert.equal(
    rewriteStatusLine(commented, 'built', 'done'),
    commented.replace('status: built   #', 'status: done   #'),
  );

  assert.throws(() => rewriteStatusLine(text, 'ready', 'built'), SpecParseError);
  assert.throws(() => rewriteStatusLine('no frontmatter\nstatus: built\n', 'built', 'done'), SpecParseError);
});
