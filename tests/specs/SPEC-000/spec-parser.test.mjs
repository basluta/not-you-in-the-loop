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

test('EARS keywords and SHALL are matched without case', () => {
  const reqs = ['when a run starts, the system shall take the lock.', 'While paused, the system Shall keep the work.', 'if it crashes, then the system shall run Scope.', 'where a DB is set, the system shall check it.', 'the system shall warn when usage is null.'];
  // The last one reads `event` if the text after a lowercase `shall` were classified too.
  assert.deepEqual(parseSpec(specText({ requirements: reqs })).requirements.map((r) => r.kind), ['event', 'state', 'unwanted', 'optional', 'ubiquitous']);
});

test('the human verification heading is matched without case, also when counting duplicates', () => {
  const mixed = specText({ objective: null, extraBody: '## Human Verification\n\n**Objective:** I look at it.' });
  assert.equal(parseSpec(mixed).humanVerification?.objective, 'I look at it.');
  const twice = specText({ extraBody: '## HUMAN VERIFICATION\n\n**Objective:** again' });
  assert.throws(() => parseSpec(twice), fieldError('humanVerification'));
});

test('the section ends at the next heading; body and master specs keep their own rules', () => {
  const later = ['## Example', '', 'Steps for later. TODO(human) is fine outside the section.'].join('\n');
  const parsed = parseSpec(specText({ extraBody: `**How I will check it:**\n1. I look.\n\n${later}` }));
  assert.match(parsed.humanVerification?.text ?? '', /1\. I look\.$/, 'the section stops before ## Example');
  assert.ok(!parsed.humanVerification?.text.includes('Example'));
  assert.ok(parsed.body.includes('## Requirements') && parsed.body.includes('## Example'), 'body is the text after the frontmatter');
  assert.ok(!parsed.body.includes('status: ready'));
  for (const objective of ['I check the whole goal.', 'TODO']) {
    const master = parseSpec(specText({ id: 'SPEC-000', kind: 'master', status: null, allow: [], objective }));
    assert.equal(master.humanVerification?.objective, objective === 'TODO' ? 'TODO(human)' : objective, 'a master spec may carry one, unchecked');
  }
  const noObjective = parseSpec(specText({ id: 'SPEC-000', kind: 'master', status: null, allow: [], objective: null, extraBody: '## Human verification\n\nLater.' }));
  assert.equal(noObjective.humanVerification, null, 'a master spec parses without an objective, and has none');
  // A ### subheading stays inside the section, so a TODO(human) under it still counts.
  const nested = specText({ extraBody: '### Steps\n\n1. I look. TODO(human)' });
  assert.throws(() => parseSpec(nested), fieldError('humanVerification'));
  assert.match(parseSpec(specText({ extraBody: '### Steps\n\n1. I look.' })).humanVerification?.text ?? '', /### Steps\n\n1\. I look\.$/);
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
  const crlfText = '\uFEFF' + specText({ requirements: ['WHEN x, THE SYSTEM SHALL y. [core]', 'THE SYSTEM SHALL z.'], eol: '\r\n' });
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

  const crlf = '\uFEFF' + specText({ status: 'built', eol: '\r\n' });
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

const BOM = String.fromCharCode(0xfeff);
const FENCE = '`'.repeat(3);

test('a BOM survives rewriteStatusLine', () => {
  const text = BOM + specText({ status: 'built' });
  const out = rewriteStatusLine(text, 'built', 'done');
  assert.ok(out.startsWith(BOM));
  assert.equal(out, text.replace('status: built', 'status: done'));
  assert.equal(parseSpec(text).frontmatter.status, 'built');
});

test('fenced code blocks hide headings, objectives and requirements', () => {
  const steps = ['**How I will check it:**', FENCE + 'bash', '# reset the demo repo', 'nyitl run', FENCE, 'Then TODO(human)'].join('\n');
  assert.throws(() => parseSpec(specText({ extraBody: steps })), fieldError('humanVerification'));
  const cleanSteps = ['**How I will check it:**', FENCE + 'bash', '# reset the demo repo', 'nyitl run', FENCE, '1. I look at the output.'].join('\n');
  const ok = parseSpec(specText({ extraBody: cleanSteps }));
  assert.match(ok.humanVerification?.text ?? '', /1\. I look at the output\.$/);

  const example = ['## Example', '', FENCE + 'markdown', '## Human verification', '', '**Objective:** an example', '- **REQ-002-01** not a requirement', FENCE].join('\n');
  const parsed = parseSpec(specText({ extraBody: example }));
  assert.equal(parsed.humanVerification?.objective, 'I run it and see it work.');
  assert.equal(parsed.requirements.length, 1);

  const tilde = ['## Example', '', '~~~', '- **REQ-001-01** duplicate inside a fence', '~~~'].join('\n');
  assert.equal(parseSpec(specText({ extraBody: tilde })).requirements.length, 1);
});

test('an empty objective does not swallow the next block', () => {
  for (const next of ['**How I will check it:**\n1. Run it', '### Steps\n1. Run it', '1. Run it', '- run it', FENCE + '\nrun\n' + FENCE, '> quote']) {
    const body = `## Human verification\n\n**Objective:**\n${next}`;
    assert.throws(() => parseSpec(specText({ objective: null, extraBody: body })), fieldError('humanVerification'), next);
  }
});

test('IF must come before THEN for an unwanted requirement', () => {
  const { requirements } = parseSpec(specText({
    requirements: ['After resetting, then checking if locked, THE SYSTEM SHALL continue.', 'IF it fails, THEN THE SYSTEM SHALL stop.'],
  }));
  assert.deepEqual(requirements.map((r) => r.kind), ['ubiquitous', 'unwanted']);
});

test('requirement errors carry the requirements field', () => {
  assert.throws(() => parseSpec(specText({ requirements: ['The system works.'] })), fieldError('requirements'));
  assert.throws(() => parseSpec(specText({ requirements: ['**REQ-001-1** THE SYSTEM SHALL work.'] })), fieldError('requirements'));
  const multi = parseSpec(specText({ requirements: ['WHEN a run starts,\n  THE SYSTEM SHALL take the lock. [core]'] }));
  assert.deepEqual(multi.requirements[0], { id: 'REQ-001-01', kind: 'event', text: 'WHEN a run starts, THE SYSTEM SHALL take the lock.', tracedTo: 'core' });
});

test('more frontmatter fields are validated and defaulted', () => {
  assert.equal(parseSpec(specText({ kind: null })).frontmatter.kind, 'task');
  assert.deepEqual(parseSpec(specText({ commit: {} })).frontmatter.commit, { type: 'feat', trailers: {} });
  assert.deepEqual(parseSpec(specText({ commit: { scope: 'core' } })).frontmatter.commit, { type: 'feat', scope: 'core', trailers: {} });
  assert.doesNotThrow(() => parseSpec(specText({ status: 'draft', allow: [] })));
  assert.throws(() => parseSpec(specText({ allow: ['../x'] })), fieldError('scope.allow'));
  assert.throws(() => parseSpec(specText({ locked: ['/abs'] })), fieldError('scope.locked'));
  assert.throws(() => parseSpec(specText({ contextFiles: ['a/{b,c}'] })), fieldError('context_files'));
  assert.throws(() => parseSpec(specText({ dependsOn: ['SPEC-1'] })), fieldError('depends_on'));
  assert.throws(() => parseSpec(specText({ verifyTest: '' })), fieldError('verify.test'));
  assert.throws(() => parseSpec(specText({ commit: { scope: 3 } })), fieldError('commit.scope'));
  assert.throws(() => parseSpec(specText({ commit: { trailers: { A: 1 } } })), fieldError('commit.trailers'));
  assert.throws(() => parseSpec(specText({ budget: { max_minutes: 3 } })), fieldError('budget.max_minutes'));
  assert.throws(() => parseSpec(specText({ budget: { max_usd: 0 } })), fieldError('budget.max_usd'));
});

test('a wrong-typed scope gives one error, not two', () => {
  assert.throws(() => parseSpec(specText({ allow: 'src/**' })), (/** @type {any} */ e) =>
    e instanceof SpecParseError && e.errors.filter((/** @type {string} */ m) => m.includes('scope.allow')).length === 1);
  for (const allow of [[123], [''], ['{a,b}']]) {
    assert.throws(() => parseSpec(specText({ allow: /** @type {any} */ (allow) })), (/** @type {any} */ e) =>
      e instanceof SpecParseError && e.errors.filter((/** @type {string} */ m) => m.includes('scope.allow')).length === 1, JSON.stringify(allow));
  }
});

test('title and commit.scope must fit on one commit header line', () => {
  for (const title of ['one\ntwo', 'one\rtwo', 'one\u0000two']) assert.throws(() => parseSpec(specText({ title })), fieldError('title'), JSON.stringify(title));
  for (const scope of ['a\nb', 'a\rb', 'a\u0000b', 'a)b', 'a(b']) {
    assert.throws(() => parseSpec(specText({ commit: { type: 'feat', scope } })), fieldError('commit.scope'), JSON.stringify(scope));
  }
});

test('parseSpec accepts only status lines rewriteStatusLine can rewrite', () => {
  for (const line of ['status : ready', 'status\t:\tready', 'status: ready # a note']) {
    const text = specText().replace('status: ready', line);
    assert.equal(parseSpec(text).frontmatter.status, 'ready', JSON.stringify(line));
    assert.equal(rewriteStatusLine(text, 'ready', 'built'), text.replace(line, line.replace('ready', 'built')), JSON.stringify(line));
  }
  for (const line of ['"status": ready', "'status': ready", 'status:\n  ready']) {
    assert.throws(() => parseSpec(specText().replace('status: ready', line)), fieldError('status'), JSON.stringify(line));
  }
  for (const line of ['status:ready', 'status: ready#note', 'status: "ready"#note']) {
    assert.throws(() => rewriteStatusLine(specText().replace('status: ready', line), 'ready', 'built'), fieldError('status'), JSON.stringify(line));
  }
});

test('structural errors have no field and name the file', () => {
  assert.throws(() => parseSpec('# no frontmatter\n'), fieldError(/** @type {any} */ (null)));
  assert.throws(() => parseSpec('---\nid: SPEC-001\n'), fieldError(/** @type {any} */ (null)));
  assert.throws(() => parseSpec('---\nid: [unclosed\n---\n'), fieldError(/** @type {any} */ (null)));
  assert.throws(() => parseSpec('---\n- a list\n---\n'), fieldError(/** @type {any} */ (null)));
  assert.throws(() => parseSpec(specText({ id: 'SPEC-1' }), { path: 'specs/x.md' }), (/** @type {any} */ e) =>
    e instanceof SpecParseError && e.message.startsWith('specs/x.md: '));
});

test('rewriteStatusLine handles single quotes and refuses bad input', () => {
  const single = specText().replace('status: ready', "status: 'built'");
  assert.equal(rewriteStatusLine(single, 'built', 'done'), single.replace("status: 'built'", "status: 'done'"));
  const text = specText({ status: 'built' });
  assert.throws(() => rewriteStatusLine(text, 'built', /** @type {any} */ ('finished')), fieldError('status'));
  assert.throws(() => rewriteStatusLine(text.replace('status: built\n', ''), 'built', 'done'), fieldError('status'));
  assert.throws(() => rewriteStatusLine(text, 'ready', 'done'), fieldError('status'));
  assert.throws(() => rewriteStatusLine('---\nstatus: built\n', 'built', 'done'), fieldError(/** @type {any} */ (null)));
  assert.throws(() => rewriteStatusLine(text.replace('status: built\n', 'status: built\nstatus: built\n'), 'built', 'done'), fieldError('status'));
});

test('specText keeps one line ending style', () => {
  const t = specText({ eol: '\r\n', objective: 'one\ntwo', extraBody: 'a\nb' });
  assert.equal(t.replace(/\r\n/g, '').includes('\n'), false);
});

test('spec budgets use integer counts and spec trailers are well formed', () => {
  assert.throws(() => parseSpec(specText({ budget: { max_iterations: 2.5 } })), fieldError('budget.max_iterations'));
  assert.doesNotThrow(() => parseSpec(specText({ budget: { max_usd: 2.5 } })));
  assert.throws(() => parseSpec(specText({ commit: { trailers: { 'Bad Name': 'x' } } })), fieldError('commit.trailers'));
  assert.throws(() => parseSpec(specText({ commit: { trailers: { Ok: 'a\nForged: b' } } })), fieldError('commit.trailers'));
  assert.doesNotThrow(() => parseSpec(specText({ commit: { trailers: { 'Changelog-IT': 'entry' } } })));
});
