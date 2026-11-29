import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import {
  loadSpecIndex, loadGoal, validateGraph, topoOrder, nextRunnable, goalStatusFromSpecs, dependentsOf, explainBlocked, GraphError,
} from '../../../packages/core/src/spec-index.mjs';
import { SpecParseError } from '../../../packages/core/src/spec-parser.mjs';
import { specText } from '../../helpers/spec-text.mjs';

/**
 * @param {Record<string, string>} files
 * @param {(dir: string) => Promise<void>} fn
 */
async function withFiles(files, fn) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-index-')));
  try {
    for (const [p, text] of Object.entries(files)) {
      await mkdir(dirname(join(dir, p)), { recursive: true });
      await writeFile(join(dir, p), text);
    }
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * @param {string} id
 * @param {string} status
 * @param {string[]} [dependsOn]
 * @param {string} [kind]
 */
const spec = (id, status, dependsOn = [], kind = 'task') =>
  specText({ id, status: kind === 'master' ? null : status, dependsOn, kind, objective: kind === 'master' ? null : undefined, allow: ['src/**'] });

/**
 * @param {Record<string, [string, string[]?, string?]>} specs id -> [status, dependsOn, kind]
 * @param {string[]} goalSpecs
 */
async function graph(specs, goalSpecs) {
  /** @type {Record<string, string>} */
  const files = {};
  for (const [id, [status, deps, kind]] of Object.entries(specs)) files[`specs/${id}.md`] = spec(id, status, deps, kind);
  files['specs/GOAL.json'] = JSON.stringify({ id: 'GOAL-test', specs: goalSpecs });
  /** @type {any} */
  let out;
  await withFiles(files, async (dir) => {
    out = { index: await loadSpecIndex(dir, 'specs'), goal: await loadGoal(dir, 'specs/GOAL.json') };
  });
  return out;
}

test('indexes specs, skipping personas, skills and plain markdown', async () => {
  await withFiles({
    'specs/SPEC-001-a.md': spec('SPEC-001', 'ready'),
    'specs/nested/SPEC-002-b.md': spec('SPEC-002', 'draft'),
    'specs/constitution.md': '# Constitution\n\nPlain text.\n',
    'specs/personas/dev.md': '---\nname: dev\n---\nA persona.\n',
    'specs/skills/goal-planner.skill.md': '---\nname: goal-planner\n---\n',
    'specs/notes.txt': 'not markdown',
  }, async (dir) => {
    const index = await loadSpecIndex(dir, 'specs');
    assert.deepEqual([...index.keys()].sort(), ['SPEC-001', 'SPEC-002']);
    const s2 = index.get('SPEC-002');
    assert.equal(s2?.path, 'specs/nested/SPEC-002-b.md');
    assert.equal(s2?.parsed.frontmatter.status, 'draft');
    assert.equal(s2?.text, spec('SPEC-002', 'draft'));
  });
});

test('a spec whose opening --- has trailing blanks is indexed, as the parser reads it', async () => {
  await withFiles({ 'specs/SPEC-001.md': spec('SPEC-001', 'ready').replace(/^---\n/, '--- \t\n') }, async (dir) => {
    assert.deepEqual([...(await loadSpecIndex(dir, 'specs')).keys()], ['SPEC-001']);
  });
});

test('a parse error names the file', async () => {
  await withFiles({ 'specs/SPEC-001.md': spec('SPEC-001', 'finished') }, async (dir) => {
    await assert.rejects(loadSpecIndex(dir, 'specs'), (/** @type {any} */ e) => e instanceof SpecParseError && e.message.includes('specs/SPEC-001.md'));
  });
});

test('duplicate IDs name both files', async () => {
  await withFiles({
    'specs/a.md': spec('SPEC-001', 'ready'),
    'specs/b.md': spec('SPEC-001', 'draft'),
  }, async (dir) => {
    await assert.rejects(loadSpecIndex(dir, 'specs'), (/** @type {any} */ e) =>
      e instanceof GraphError && e.message.includes('specs/a.md') && e.message.includes('specs/b.md'));
  });
});

test('GOAL.json requires id and a specs array', async () => {
  for (const goal of ['{"specs":["SPEC-001"]}', '{"id":"G"}', '{"id":"G","specs":"SPEC-001"}', 'not json']) {
    await withFiles({ 'specs/GOAL.json': goal }, async (dir) => {
      await assert.rejects(loadGoal(dir, 'specs/GOAL.json'), (/** @type {any} */ e) => e instanceof GraphError && e.message.includes('specs/GOAL.json'), goal);
    });
  }
  await withFiles({ 'specs/GOAL.json': '{"id":"G","title":"T","budget":{"max_usd":5},"specs":["SPEC-001"]}' }, async (dir) => {
    assert.deepEqual(await loadGoal(dir, 'specs/GOAL.json'), { id: 'G', title: 'T', budget: { max_usd: 5 }, specs: ['SPEC-001'] });
  });
});

test('rejects unknown IDs, cycles and master dependencies', async () => {
  const unknown = await graph({ 'SPEC-001': ['ready'] }, ['SPEC-001', 'SPEC-009']);
  assert.throws(() => validateGraph(unknown.index, unknown.goal), (/** @type {any} */ e) => e instanceof GraphError && e.message.includes('SPEC-009'));
  const unknownDep = await graph({ 'SPEC-001': ['ready', ['SPEC-008']] }, ['SPEC-001']);
  assert.throws(() => validateGraph(unknownDep.index, unknownDep.goal), (/** @type {any} */ e) => e instanceof GraphError && e.message.includes('SPEC-008'));
  const cycle = await graph({ 'SPEC-001': ['ready', ['SPEC-002']], 'SPEC-002': ['ready', ['SPEC-001']] }, ['SPEC-001', 'SPEC-002']);
  assert.throws(() => validateGraph(cycle.index, cycle.goal), (/** @type {any} */ e) =>
    e instanceof GraphError && e.message.includes('SPEC-001 -> SPEC-002 -> SPEC-001'));
  const master = await graph({ 'SPEC-000': ['', [], 'master'], 'SPEC-001': ['ready', ['SPEC-000']] }, ['SPEC-001']);
  assert.throws(() => validateGraph(master.index, master.goal), (/** @type {any} */ e) => e instanceof GraphError && /master/.test(e.message));
  const masterInGoal = await graph({ 'SPEC-000': ['', [], 'master'] }, ['SPEC-000']);
  assert.throws(() => validateGraph(masterInGoal.index, masterInGoal.goal), (/** @type {any} */ e) => e instanceof GraphError && /master/.test(e.message));
  const ok = await graph({ 'SPEC-001': ['ready'], 'SPEC-002': ['ready', ['SPEC-001']] }, ['SPEC-001', 'SPEC-002']);
  assert.doesNotThrow(() => validateGraph(ok.index, ok.goal));
});

test('orders topologically with ID tie-break', async () => {
  const { index } = await graph({
    'SPEC-004': ['ready'],
    'SPEC-001': ['ready', ['SPEC-003']],
    'SPEC-003': ['ready'],
    'SPEC-002': ['ready', ['SPEC-004']],
  }, []);
  assert.deepEqual(topoOrder(index, ['SPEC-001', 'SPEC-002', 'SPEC-003', 'SPEC-004']), ['SPEC-003', 'SPEC-001', 'SPEC-004', 'SPEC-002']);
  assert.deepEqual(topoOrder(index, ['SPEC-002', 'SPEC-001']), ['SPEC-001', 'SPEC-002']);
});

test('a built dependency unblocks its dependents; a ready one does not', async () => {
  const blocked = await graph({ 'SPEC-001': ['draft'], 'SPEC-002': ['ready', ['SPEC-001']] }, ['SPEC-001', 'SPEC-002']);
  assert.equal(nextRunnable(blocked.index, blocked.goal, {}), null);
  assert.deepEqual(explainBlocked(blocked.index, blocked.goal), ['SPEC-001 is draft', 'SPEC-002 waits for SPEC-001 (draft)']);
  const readyDep = await graph({ 'SPEC-001': ['ready'], 'SPEC-002': ['ready', ['SPEC-001']] }, ['SPEC-002', 'SPEC-001']);
  assert.equal(nextRunnable(readyDep.index, readyDep.goal, {}), 'SPEC-001');
  const built = await graph({ 'SPEC-001': ['built'], 'SPEC-002': ['ready', ['SPEC-001']] }, ['SPEC-001', 'SPEC-002']);
  assert.equal(nextRunnable(built.index, built.goal, {}), 'SPEC-002');
  const done = await graph({ 'SPEC-001': ['done'], 'SPEC-002': ['ready', ['SPEC-001']] }, ['SPEC-001', 'SPEC-002']);
  assert.equal(nextRunnable(done.index, done.goal, {}), 'SPEC-002');
  const outsideGoal = await graph({ 'SPEC-001': ['built'], 'SPEC-002': ['ready', ['SPEC-001']] }, ['SPEC-002']);
  assert.equal(nextRunnable(outsideGoal.index, outsideGoal.goal, {}), 'SPEC-002');
});

test('targetSpec restricts the choice', async () => {
  const g = await graph({ 'SPEC-001': ['ready'], 'SPEC-002': ['ready', ['SPEC-001']], 'SPEC-003': ['ready'] }, ['SPEC-001', 'SPEC-002', 'SPEC-003']);
  assert.equal(nextRunnable(g.index, g.goal, { targetSpec: 'SPEC-003' }), 'SPEC-003');
  assert.equal(nextRunnable(g.index, g.goal, { targetSpec: 'SPEC-002' }), null);
  assert.equal(nextRunnable(g.index, g.goal, { targetSpec: null }), 'SPEC-001');
});

test('goal status: any built → awaiting-verification, all done → done, else idle', async () => {
  const awaiting = await graph({ 'SPEC-001': ['built'], 'SPEC-002': ['done'], 'SPEC-003': ['draft'] }, ['SPEC-001', 'SPEC-002', 'SPEC-003']);
  assert.equal(goalStatusFromSpecs(awaiting.index, awaiting.goal), 'awaiting-verification');
  const done = await graph({ 'SPEC-001': ['done'], 'SPEC-002': ['done'] }, ['SPEC-001', 'SPEC-002']);
  assert.equal(goalStatusFromSpecs(done.index, done.goal), 'done');
  const idle = await graph({ 'SPEC-001': ['done'], 'SPEC-002': ['ready'] }, ['SPEC-001', 'SPEC-002']);
  assert.equal(goalStatusFromSpecs(idle.index, idle.goal), 'idle');
});

test('dependentsOf is transitive', async () => {
  const g = await graph({
    'SPEC-001': ['built'],
    'SPEC-002': ['built', ['SPEC-001']],
    'SPEC-003': ['built', ['SPEC-002']],
    'SPEC-004': ['built'],
  }, ['SPEC-003', 'SPEC-001', 'SPEC-002', 'SPEC-004']);
  assert.deepEqual(dependentsOf(g.index, g.goal, 'SPEC-001'), ['SPEC-002', 'SPEC-003']);
  assert.deepEqual(dependentsOf(g.index, g.goal, 'SPEC-003'), []);
});

test('ordering follows dependencies that pass through specs outside the set', async () => {
  // SPEC-001 <- SPEC-003 <- SPEC-004 (outside the goal) <- SPEC-002
  const g = await graph({
    'SPEC-001': ['built'],
    'SPEC-003': ['built', ['SPEC-001']],
    'SPEC-004': ['built', ['SPEC-003']],
    'SPEC-002': ['built', ['SPEC-004']],
  }, ['SPEC-001', 'SPEC-003', 'SPEC-002']);
  assert.deepEqual(topoOrder(g.index, ['SPEC-002', 'SPEC-003']), ['SPEC-003', 'SPEC-002']);
  assert.deepEqual(dependentsOf(g.index, g.goal, 'SPEC-001'), ['SPEC-003', 'SPEC-002']);
  const r = await graph({
    'SPEC-003': ['ready'],
    'SPEC-004': ['built', ['SPEC-003']],
    'SPEC-002': ['ready', ['SPEC-004']],
  }, ['SPEC-002', 'SPEC-003']);
  assert.equal(nextRunnable(r.index, r.goal, {}), 'SPEC-003');
});

test('dependentsOf is topological, not alphabetical', async () => {
  const g = await graph({
    'SPEC-001': ['built'],
    'SPEC-003': ['built', ['SPEC-001']],
    'SPEC-002': ['built', ['SPEC-003']],
  }, ['SPEC-001', 'SPEC-002', 'SPEC-003']);
  assert.deepEqual(dependentsOf(g.index, g.goal, 'SPEC-001'), ['SPEC-003', 'SPEC-002']);
});

test('every transitive dependency must be built or done', async () => {
  const g = await graph({
    'SPEC-001': ['draft'],
    'SPEC-002': ['built', ['SPEC-001']],
    'SPEC-003': ['ready', ['SPEC-002']],
  }, ['SPEC-001', 'SPEC-002', 'SPEC-003']);
  assert.equal(nextRunnable(g.index, g.goal), null);
  assert.equal(nextRunnable(g.index, g.goal, { targetSpec: 'SPEC-003' }), null);
  assert.deepEqual(explainBlocked(g.index, g.goal), ['SPEC-001 is draft', 'SPEC-003 waits for SPEC-001 (draft)']);
});

test('a ready dependency outside the goal blocks its dependent', async () => {
  const g = await graph({ 'SPEC-001': ['ready'], 'SPEC-002': ['ready', ['SPEC-001']] }, ['SPEC-002']);
  assert.equal(nextRunnable(g.index, g.goal, {}), null);
  assert.deepEqual(explainBlocked(g.index, g.goal), ['SPEC-002 waits for SPEC-001 (ready)']);
});

test('explainBlocked lists every unmet dependency, or nothing', async () => {
  const g = await graph({ 'SPEC-001': ['ready'], 'SPEC-002': ['draft'], 'SPEC-003': ['ready', ['SPEC-001', 'SPEC-002']] }, ['SPEC-003']);
  assert.deepEqual(explainBlocked(g.index, g.goal), ['SPEC-003 waits for SPEC-001 (ready), SPEC-002 (draft)']);
  const free = await graph({ 'SPEC-001': ['ready'] }, ['SPEC-001']);
  assert.deepEqual(explainBlocked(free.index, free.goal), []);
});

test('targetSpec outside the goal or empty matches nothing', async () => {
  const g = await graph({ 'SPEC-001': ['ready'] }, ['SPEC-001']);
  assert.equal(nextRunnable(g.index, g.goal, { targetSpec: 'SPEC-009' }), null);
  assert.equal(nextRunnable(g.index, g.goal, { targetSpec: '' }), null);
});

test('cycles: lasso and self-dependency', async () => {
  const lasso = await graph({ 'SPEC-001': ['ready', ['SPEC-002']], 'SPEC-002': ['ready', ['SPEC-003']], 'SPEC-003': ['ready', ['SPEC-002']] }, ['SPEC-001']);
  assert.throws(() => validateGraph(lasso.index, lasso.goal), (/** @type {any} */ e) =>
    e instanceof GraphError && e.message.endsWith('SPEC-002 -> SPEC-003 -> SPEC-002'));
  const self = await graph({ 'SPEC-001': ['ready', ['SPEC-001']] }, ['SPEC-001']);
  assert.throws(() => validateGraph(self.index, self.goal), (/** @type {any} */ e) => e instanceof GraphError && e.message.includes('SPEC-001 -> SPEC-001'));
  assert.throws(() => topoOrder(self.index, ['SPEC-001']), GraphError);
});

test('an empty goal is idle', async () => {
  const g = await graph({ 'SPEC-001': ['done'] }, []);
  assert.equal(goalStatusFromSpecs(g.index, g.goal), 'idle');
});

test('the index handles a missing dir, BOM, CRLF and a trailing slash', async () => {
  await withFiles({ 'other/x.md': 'x' }, async (dir) => {
    await assert.rejects(loadSpecIndex(dir, 'specs'), GraphError);
  });
  const crlf = String.fromCharCode(0xfeff) + specText({ id: 'SPEC-001', eol: '\r\n' });
  await withFiles({ 'specs/SPEC-001.md': crlf }, async (dir) => {
    const index = await loadSpecIndex(dir, 'specs/');
    assert.equal(index.get('SPEC-001')?.path, 'specs/SPEC-001.md');
    assert.equal(index.get('SPEC-001')?.parsed.eol, '\r\n');
  });
});

test('GOAL.json errors are precise', async () => {
  const bad = ['null', '[]', '{"id":"  ","specs":[]}', '{"id":"G","specs":[""]}', '{"id":"G","specs":[3]}', '{"id":"G","specs":["SPEC-001","SPEC-001"]}',
    '{"id":"G","specs":[],"title":3}', '{"id":"G","specs":[],"budget":[]}', '{"id":"G","specs":[],"budget":{"max_minutes":1}}', '{"id":"G","specs":[],"budget":{"max_usd":0}}'];
  for (const goal of bad) {
    await withFiles({ 'specs/GOAL.json': goal }, async (dir) => {
      await assert.rejects(loadGoal(dir, 'specs/GOAL.json'), GraphError, goal);
    });
  }
  await withFiles({}, async (dir) => {
    await assert.rejects(loadGoal(dir, 'specs/GOAL.json'), (/** @type {any} */ e) => e instanceof GraphError && /does not exist/.test(e.message));
  });
  await withFiles({ 'specs/GOAL.json/x': '' }, async (dir) => {
    await assert.rejects(loadGoal(dir, 'specs/GOAL.json'), (/** @type {any} */ e) => !(e instanceof GraphError) && e.code === 'EISDIR');
  });
  await withFiles({ 'specs/GOAL.json': '{"id":"G","specs":[],"budget":{"max_usd":null,"max_tokens":5}}' }, async (dir) => {
    assert.deepEqual((await loadGoal(dir, 'specs/GOAL.json')).budget, { max_usd: null, max_tokens: 5 });
  });
});
