import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { loadSpecIndex, loadGoal, validateGraph } from '../../../packages/core/src/spec-index.mjs';
import { loadConfig } from '../../../packages/core/src/config.mjs';
import { parseSpec } from '../../../packages/core/src/spec-parser.mjs';
import { selectSuites, isEntryPoint } from '../../../scripts/run-tests.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));

const index = () => loadSpecIndex(root, 'specs');

/** @param {string} id */
async function indexed(id) {
  const entry = (await index()).get(id);
  assert.ok(entry, `${id} is in the spec index`);
  return entry;
}

const PLANNED = {
  'SPEC-002': { allow: ['packages/core/src/manual-watcher.mjs', 'packages/cli/src/commands/watch.mjs', 'tests/specs/SPEC-002/**'], dependsOn: [] },
  'SPEC-003': { allow: ['packages/core/src/gates/db.mjs', 'packages/core/src/db/**', 'tests/specs/SPEC-003/**'], dependsOn: [] },
  'SPEC-004': { allow: ['packages/server/**', 'packages/cli/src/commands/ui.mjs', 'tests/specs/SPEC-004/**'], dependsOn: [] },
  'SPEC-005': { allow: ['packages/dashboard/**', 'tests/specs/SPEC-005/**'], dependsOn: ['SPEC-004'] },
  'SPEC-006': {
    allow: ['packages/plugin-personas/src/driver/**', 'packages/plugin-personas/src/index.mjs', 'tests/repro/**', 'tests/specs/SPEC-006/**'],
    dependsOn: ['SPEC-003', 'SPEC-017'],
  },
};

const EXTENSIONS = {
  'SPEC-007': [], 'SPEC-008': ['SPEC-007'], 'SPEC-009': ['SPEC-008'], 'SPEC-010': ['SPEC-009'], 'SPEC-011': ['SPEC-010'],
  'SPEC-012': ['SPEC-011'], 'SPEC-013': ['SPEC-011'], 'SPEC-014': ['SPEC-011', 'SPEC-013'], 'SPEC-015': ['SPEC-012', 'SPEC-013', 'SPEC-014'],
  'SPEC-016': ['SPEC-011'], 'SPEC-017': ['SPEC-016'],
};

test('every spec parses and the goal graph is valid', async () => {
  const specs = await index();
  const goal = await loadGoal(root, 'specs/GOAL.json');
  validateGraph(specs, goal);
  const expected = Array.from({ length: 17 }, (_, i) => `SPEC-${String(i + 1).padStart(3, '0')}`);
  assert.deepEqual(goal.specs, expected);
  assert.equal(goal.id, 'GOAL-bootstrap');
  assert.deepEqual(goal.budget, { max_tokens: 5000000, max_usd: 50 });
});

test('SPEC-000 is master and every requirement is traced', async () => {
  const { parsed } = await indexed('SPEC-000');
  assert.equal(parsed.frontmatter.kind, 'master');
  assert.ok(parsed.requirements.length > 0);
  const ids = new Set(parsed.requirements.map((r) => r.id));
  for (const r of parsed.requirements) assert.ok(r.tracedTo, `${r.id} carries [core] or [SPEC-NNN]`);
  const specs = await index();
  for (const r of parsed.requirements) {
    if (r.tracedTo !== 'core') assert.ok(specs.has(/** @type {string} */ (r.tracedTo)), `${r.id} traces to an indexed spec`);
  }
  // The design-coverage table maps every design subsection §5.1–§5.14 to requirements that exist.
  for (let n = 1; n <= 14; n++) {
    const row = parsed.body.split('\n').find((l) => l.startsWith(`| §5.${n} `));
    assert.ok(row, `§5.${n} has a row in the design coverage table`);
    const refs = row.match(/REQ-000-\d+/g) ?? [];
    assert.ok(refs.length > 0, `§5.${n} maps to at least one requirement`);
    for (const ref of refs) assert.ok(ids.has(ref), `${ref} exists`);
  }
});

test('SPEC-001 is ready with the Task 22 contract and the owner\'s objective', async () => {
  const { parsed } = await indexed('SPEC-001');
  const fm = parsed.frontmatter;
  assert.equal(fm.status, 'ready');
  assert.deepEqual(fm.scope.allow, ['packages/core/src/gates/auditor.mjs', 'packages/core/src/auditor/**', 'tests/specs/SPEC-001/**']);
  assert.deepEqual(fm.scope.locked, ['tests/specs/SPEC-001/acceptance.test.mjs']);
  assert.equal(fm.verify.test, "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-001/**/*.test.mjs'");
  assert.deepEqual(fm.budget, { max_iterations: 8, max_tokens: 400000, max_usd: 10 });
  assert.deepEqual(parsed.requirements.map((r) => r.id), ['01', '02', '03', '04', '05', '06', '07'].map((n) => `REQ-001-${n}`));
  assert.ok(parsed.humanVerification && !parsed.humanVerification.objective.includes('TODO(human)'), 'the owner declared the objective');
});

test('SPEC-002…006 are drafts with the designed dependencies', async () => {
  for (const [id, plan] of Object.entries(PLANNED)) {
    const { parsed } = await indexed(id);
    const fm = parsed.frontmatter;
    assert.equal(fm.kind, 'task', id);
    assert.equal(fm.status, 'draft', id);
    assert.deepEqual(fm.scope.allow, plan.allow, id);
    assert.deepEqual(fm.depends_on, plan.dependsOn, id);
    assert.ok(parsed.requirements.length >= 5, `${id} has full EARS requirements`);
    assert.match(parsed.body, /\*\*Objective:\*\* TODO\(human\)/, id);
  }
  const { parsed } = await indexed('SPEC-006');
  assert.ok(parsed.requirements.some((r) => /never record a verdict/i.test(r.text)), 'personas never record a verdict');
});

test('SPEC-007…017 are drafts in the goal with their designed dependencies', async () => {
  for (const [id, dependsOn] of Object.entries(EXTENSIONS)) {
    const { parsed } = await indexed(id);
    assert.equal(parsed.frontmatter.status, 'draft', id);
    assert.deepEqual(parsed.frontmatter.depends_on, dependsOn, id);
    assert.match(parsed.body, /\*\*Objective:\*\* TODO\(human\)/, id);
  }
});

test('the impatient developer persona has the planned frontmatter', async () => {
  const text = await readFile(join(root, 'specs/personas/developer-impatient.md'), 'utf8');
  const fm = text.split('---\n')[1];
  for (const line of ['name: ', 'role: developer', 'device: laptop', 'network: slow-3g', 'patience_seconds: 3', 'goals:', 'frustrations:']) {
    assert.ok(fm.includes(line), `frontmatter has ${line}`);
  }
});

test('nyitl.config.mjs loads with an agy auditor on a different family than the builder', async () => {
  const config = await loadConfig(root);
  assert.equal(config.builder.adapter, 'claude');
  assert.equal(config.auditor?.adapter, 'agy');
  assert.equal(config.auditor?.model, 'gemini-4-neon-xhigh');
  assert.notEqual(config.auditor?.adapter, config.builder.adapter);
  assert.deepEqual(config.context.files, ['AGENTS.md']);
  assert.equal(config.verify.typecheck, 'npm run typecheck');
});

test('selectSuites includes SPEC-000 and built or done specs only', () => {
  /** @param {string} id @param {string} status @param {string} [kind] */
  const entry = (id, status, kind = 'task') => {
    const text = `---\nid: ${id}\ntitle: T\nkind: ${kind}\n${kind === 'task' ? `status: ${status}\n` : ''}scope:\n  allow: ["src/**"]\n---\n# ${id}\n\n## Human verification\n\n**Objective:** ${status === 'draft' ? 'TODO(human)' : 'I check it.'}\n`;
    return [id, { id, path: `specs/${id}.md`, text, parsed: parseSpec(text, `specs/${id}.md`) }];
  };
  const specs = new Map(/** @type {any} */ ([
    entry('SPEC-000', '', 'master'), entry('SPEC-001', 'built'), entry('SPEC-002', 'done'),
    entry('SPEC-003', 'ready'), entry('SPEC-004', 'draft'), entry('SPEC-005', 'done'),
  ]));
  const dirs = ['tests/specs/SPEC-000', 'tests/specs/SPEC-001', 'tests/specs/SPEC-002', 'tests/specs/SPEC-003', 'tests/specs/SPEC-004'];
  // SPEC-005 is done but has no suite directory, so it is left out.
  assert.deepEqual(selectSuites(specs, dirs), ['tests/specs/SPEC-000', 'tests/specs/SPEC-001', 'tests/specs/SPEC-002']);
});

test('the test runner recognises itself when started through a symbolic link', async () => {
  const script = fileURLToPath(new URL('../../../scripts/run-tests.mjs', import.meta.url));
  const moduleUrl = new URL('../../../scripts/run-tests.mjs', import.meta.url).href;
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-link-')));
  try {
    const link = join(dir, 'run-tests.mjs');
    await symlink(script, link);
    assert.equal(isEntryPoint(link, moduleUrl), true, 'a symlinked path to the script still runs the suite');
    assert.equal(isEntryPoint(script, moduleUrl), true);
    assert.equal(isEntryPoint(join(dir, 'missing.mjs'), moduleUrl), false);
    assert.equal(isEntryPoint(undefined, moduleUrl), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
