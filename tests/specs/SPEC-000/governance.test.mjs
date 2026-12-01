import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { loadSpecIndex, loadGoal, validateGraph } from '../../../packages/core/src/spec-index.mjs';
import { loadConfig } from '../../../packages/core/src/config.mjs';
import { parseSpec } from '../../../packages/core/src/spec-parser.mjs';
import { selectSuites, isEntryPoint } from '../../../scripts/run-tests.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));

const index = () => loadSpecIndex(root, 'specs');

/**
 * This suite runs on every spec's verify command and builders cannot edit it,
 * so it checks lifecycle invariants, never a status snapshot: a draft carries
 * TODO(human); any later status carries the owner's objective.
 * @param {string} id
 * @param {import('../../../packages/core/src/types.mjs').ParsedSpec} parsed
 */
function assertLifecycle(id, parsed) {
  const status = /** @type {string} */ (parsed.frontmatter.status);
  assert.ok(['draft', 'ready', 'built', 'done'].includes(status), `${id} has a known status`);
  if (status === 'draft') assert.match(parsed.body, /\*\*Objective:\*\* TODO\(human\)/, `${id} is a draft awaiting its objective`);
  else assert.ok(parsed.humanVerification && !parsed.humanVerification.objective.includes('TODO(human)'), `${id} carries the owner's objective`);
}

/** @param {string} id */
async function indexed(id) {
  const entry = (await index()).get(id);
  assert.ok(entry, `${id} is in the spec index`);
  return entry;
}

const PLANNED = {
  'SPEC-002': { allow: ['packages/core/src/manual-watcher.mjs', 'packages/cli/src/commands/watch.mjs', 'tests/specs/SPEC-002/**'], dependsOn: [] },
  'SPEC-003': { allow: ['packages/core/src/gates/db.mjs', 'packages/core/src/db/**', 'packages/core/src/config.mjs', 'packages/core/src/types.mjs', 'tests/specs/SPEC-003/**'], dependsOn: ['SPEC-011'] },
  'SPEC-004': { allow: ['packages/server/**', 'packages/cli/src/commands/ui.mjs', 'tests/specs/SPEC-004/**'], dependsOn: [] },
  'SPEC-005': { allow: ['packages/dashboard/**', 'tests/specs/SPEC-005/**'], dependsOn: ['SPEC-004'] },
  'SPEC-006': {
    allow: ['packages/plugin-personas/src/driver/**', 'packages/plugin-personas/src/index.mjs', 'tests/repro/**', 'tests/specs/SPEC-006/**'],
    dependsOn: ['SPEC-003', 'SPEC-017'],
  },
};

const EXTENSIONS = {
  'SPEC-007': [], 'SPEC-008': ['SPEC-007'], 'SPEC-009': ['SPEC-008'], 'SPEC-010': ['SPEC-009'], 'SPEC-011': ['SPEC-010'],
  'SPEC-012': ['SPEC-011'], 'SPEC-013': ['SPEC-011'], 'SPEC-014': ['SPEC-011', 'SPEC-013'], 'SPEC-015': ['SPEC-012', 'SPEC-013', 'SPEC-014', 'SPEC-026'],
  'SPEC-016': ['SPEC-011'], 'SPEC-017': ['SPEC-016'],
  'SPEC-018': ['SPEC-001', 'SPEC-010', 'SPEC-026'], 'SPEC-019': ['SPEC-011'], 'SPEC-020': ['SPEC-018', 'SPEC-019'], 'SPEC-021': ['SPEC-019', 'SPEC-020'],
  'SPEC-022': ['SPEC-015'], 'SPEC-023': ['SPEC-015', 'SPEC-022'], 'SPEC-024': ['SPEC-020', 'SPEC-021'], 'SPEC-025': ['SPEC-024'],
  'SPEC-026': ['SPEC-011'], 'SPEC-027': ['SPEC-026'],
};

test('every spec parses and the goal graph is valid', async () => {
  const specs = await index();
  const goal = await loadGoal(root, 'specs/GOAL.json');
  validateGraph(specs, goal);
  const baseline = Array.from({ length: 27 }, (_, i) => `SPEC-${String(i + 1).padStart(3, '0')}`);
  for (const id of baseline) assert.ok(goal.specs.includes(id), `the goal still lists ${id}`);
  assert.equal(goal.id, 'GOAL-bootstrap');
  assert.ok((goal.budget?.max_tokens ?? 0) > 0 && (goal.budget?.max_usd ?? 0) > 0, 'the goal has a positive budget');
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

test('SPEC-001 keeps the Task 22 contract and, past draft, the owner\'s objective', async () => {
  const { parsed } = await indexed('SPEC-001');
  const fm = parsed.frontmatter;
  assert.notEqual(fm.status, 'draft', 'SPEC-001 was promoted with its locked tests');
  assertLifecycle('SPEC-001', parsed);
  assert.deepEqual(fm.scope.allow, ['packages/core/src/gates/auditor.mjs', 'packages/core/src/auditor/**', 'tests/specs/SPEC-001/**']);
  assert.deepEqual(fm.scope.locked, ['tests/specs/SPEC-001/acceptance.test.mjs']);
  assert.equal(fm.verify.test, "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-001/**/*.test.mjs'");
  for (const k of ['max_iterations', 'max_tokens', 'max_usd']) assert.ok((fm.budget[/** @type {'max_usd'} */ (k)] ?? 0) > 0, `budget.${k} is positive`);
  assert.deepEqual(parsed.requirements.map((r) => r.id), ['01', '02', '03', '04', '05', '06', '07'].map((n) => `REQ-001-${n}`));
});

test('SPEC-002…006 keep their designed scope and dependencies through their lifecycle', async () => {
  for (const [id, plan] of Object.entries(PLANNED)) {
    const { parsed } = await indexed(id);
    const fm = parsed.frontmatter;
    assert.equal(fm.kind, 'task', id);
    assertLifecycle(id, parsed);
    assert.deepEqual(fm.scope.allow, plan.allow, id);
    assert.deepEqual(fm.depends_on, plan.dependsOn, id);
    assert.ok(parsed.requirements.length >= 5, `${id} has full EARS requirements`);
  }
  const { parsed } = await indexed('SPEC-006');
  assert.ok(parsed.requirements.some((r) => /never record a verdict/i.test(r.text)), 'personas never record a verdict');
});

test('SPEC-007…017 keep their designed dependencies through their lifecycle', async () => {
  for (const [id, dependsOn] of Object.entries(EXTENSIONS)) {
    const { parsed } = await indexed(id);
    assert.equal(parsed.frontmatter.kind, 'task', id);
    assertLifecycle(id, parsed);
    assert.deepEqual(parsed.frontmatter.depends_on, dependsOn, id);
    assert.ok(parsed.requirements.length > 0, `${id} has requirements`);
  }
});

test('the constitution holds the nine articles and points to AGENTS.md and MANIFESTO.md', async () => {
  const config = await loadConfig(root);
  const text = await readFile(join(root, config.paths.constitution), 'utf8');
  for (let n = 1; n <= 9; n++) assert.match(text, new RegExp(`^${n}\\. \\*\\*`, 'm'), `article ${n}`);
  assert.match(text, /AGENTS\.md/);
  assert.match(text, /MANIFESTO\.md/);
});

test('the impatient developer persona has the planned frontmatter', async () => {
  const { parse } = await import('yaml');
  const text = await readFile(join(root, 'specs/personas/developer-impatient.md'), 'utf8');
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text);
  assert.ok(m, 'the persona has a frontmatter block and a body');
  const fm = parse(m[1]);
  assert.ok(typeof fm.name === 'string' && fm.name.trim() !== '');
  assert.equal(fm.role, 'developer');
  assert.equal(fm.device, 'laptop');
  assert.equal(fm.network, 'slow-3g');
  assert.equal(fm.patience_seconds, 3);
  assert.ok(Array.isArray(fm.goals) && fm.goals.length > 0);
  assert.ok(Array.isArray(fm.frustrations) && fm.frustrations.length > 0);
  assert.ok(m[2].trim().length > 0, 'the body is prose');
});

test('nyitl.config.mjs loads with an auditor on a different family than the builder', async () => {
  const config = await loadConfig(root);
  assert.ok(config.auditor?.adapter, 'an auditor adapter is configured');
  assert.notEqual(config.auditor?.adapter, config.builder.adapter, 'maker and checker never share an adapter');
  // Context files are also on the global deny list: both instruction files stay out of a builder's reach.
  for (const f of ['AGENTS.md', 'CLAUDE.md']) assert.ok(config.context.files.includes(f), f);
  for (const f of config.context.files) assert.ok(existsSync(join(root, f)), `${f} exists`);
  assert.ok((config.verify.typecheck ?? '').trim() !== '', 'a typecheck runs');
  assert.ok(Array.isArray(config.tamper.watch));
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
