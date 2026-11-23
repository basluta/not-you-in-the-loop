// Builds spec Markdown for tests. `null` omits an optional field; empty
// arrays are omitted so the parser's defaults are exercised.

/**
 * @param {object} [o]
 * @param {string} [o.id]
 * @param {string} [o.title]
 * @param {string|null} [o.kind] `null` omits the field.
 * @param {string|null} [o.status]
 * @param {any} [o.allow]
 * @param {any} [o.deny]
 * @param {any} [o.locked]
 * @param {string[]} [o.dependsOn]
 * @param {string[]} [o.contextFiles]
 * @param {string|null} [o.verifyTest]
 * @param {string} [o.typecheck]
 * @param {object} [o.budget]
 * @param {object|null} [o.commit]
 * @param {string[]} [o.requirements] Plain text gets an automatic `**REQ-NNN-NN**`; text starting with `**REQ-` is kept as is.
 * @param {string|null} [o.objective] `null` omits the section, `'TODO'` writes `TODO(human)`.
 * @param {string} [o.extraBody]
 * @param {'\n'|'\r\n'} [o.eol]
 * @returns {string}
 */
export function specText(o = {}) {
  const {
    id = 'SPEC-001',
    title = 'Demo feature',
    kind = 'task',
    status = 'ready',
    allow = ['src/**', 'tests/specs/SPEC-001/**'],
    deny = [],
    locked = [],
    dependsOn = [],
    contextFiles = [],
    verifyTest = 'node --test tests',
    typecheck,
    budget,
    commit = { type: 'feat' },
    requirements = ['THE SYSTEM SHALL work.'],
    objective = 'I run it and see it work.',
    extraBody = '',
    eol = '\n',
  } = o;
  const j = JSON.stringify;
  const num = /^SPEC-(\d{3})$/.exec(id)?.[1] ?? '001';
  const fm = ['---', `id: ${id}`, `title: ${j(title)}`];
  if (kind !== null) fm.push(`kind: ${kind}`);
  if (status !== null) fm.push(`status: ${status}`);
  if (dependsOn.length) fm.push(`depends_on: ${j(dependsOn)}`);
  if (contextFiles.length) fm.push(`context_files: ${j(contextFiles)}`);
  if (commit !== null) fm.push(`commit: ${j(commit)}`);
  fm.push('scope:', `  allow: ${j(allow)}`);
  if (!Array.isArray(deny) || deny.length) fm.push(`  deny: ${j(deny)}`);
  if (!Array.isArray(locked) || locked.length) fm.push(`  locked: ${j(locked)}`);
  const verify = [];
  if (verifyTest !== null) verify.push(`  test: ${j(verifyTest)}`);
  if (typecheck !== undefined) verify.push(`  typecheck: ${j(typecheck)}`);
  if (verify.length) fm.push('verify:', ...verify);
  if (budget !== undefined) fm.push(`budget: ${j(budget)}`);
  fm.push('---');

  const body = ['', `# ${id}: ${title}`, '', '## Requirements', ''];
  requirements.forEach((r, i) => {
    body.push(r.startsWith('**REQ-') ? `- ${r}` : `- **REQ-${num}-${String(i + 1).padStart(2, '0')}** ${r}`);
  });
  if (objective !== null) {
    body.push('', '## Human verification', '', `**Objective:** ${objective === 'TODO' ? 'TODO(human)' : objective}`);
  }
  if (extraBody) body.push('', extraBody);
  body.push('');
  // Embedded newlines (multi-line objective or extra body) follow `eol` too.
  return [...fm, ...body].join('\n').replace(/\n/g, eol);
}
